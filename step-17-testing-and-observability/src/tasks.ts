import { env } from "cloudflare:workers";
import type {
  CreateTaskParams,
  DetailedTask,
  Task,
  TaskAccess,
  TaskStore,
} from "@modelcontextprotocol/server/ext/tasks";
import { ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import {
  REPORT_CONFIRM_EVENT,
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
  clearReportPendingInput,
  insertReport,
  markReportCancelled,
  markReportFailed,
  reportElicitResultSchema,
  reportPendingInputSchema,
  selectReport,
  type ReportWorkflowBinding,
  type ReportWorkflowInstance,
  type WorkflowInstanceInfo,
} from "./reports";
import {
  currentMembership,
  tenantTier,
  type Tenant,
  type TenantEnvelope,
} from "./tenant";

// The MCP Tasks store for sales reports (step 14).
//
// Tasks must be durable: the Worker is stateless, and a task outlives the
// request that started it. So the store keeps its state where the work does:
//   - the report row in Neon (owner, year, status, current step, pending input)
//   - the Cloudflare Workflow instance named by the task ID
// A task handle is therefore just the Workflow instance ID (the report ID),
// and any copy of the Worker can answer tasks/get for it.
//
// Ownership: a task's principal is `[orgId, userId]` as JSON. Every get,
// update and cancel re-derives it from the signed-in request and refuses a
// task that belongs to anyone else with the same "Task not found" answer as an
// unknown ID, so a guessed ID reveals nothing.

export function taskPrincipal(tenant: Pick<Tenant, "orgId" | "userId">): string {
  return JSON.stringify([tenant.orgId, tenant.userId]);
}

export function parseTaskPrincipal(
  principal: string | undefined,
): { orgId: string; userId: string } | null {
  if (!principal) return null;
  try {
    const value: unknown = JSON.parse(principal);
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      typeof value[0] !== "string" ||
      typeof value[1] !== "string" ||
      value[0].length === 0 ||
      value[1].length === 0
    ) {
      return null;
    }
    return { orgId: value[0], userId: value[1] };
  } catch {
    return null;
  }
}

const taskContextSchema = z
  .object({
    envelope: z
      .object({
        orgId: z.string().min(1).max(200),
        userId: z.string().min(1).max(200),
        requestId: z.string().min(1).max(200),
      })
      .strict(),
    year: z.number().int().min(2000).max(2100),
  })
  .strict();

type TaskReportRow = {
  report_id: string;
  created_by: string;
  year: number;
  status: string;
  current_step: string;
  summary: unknown;
  approved_by: string | null;
  error_reason: string | null;
  pending_input: unknown;
  input_answered_by: string | null;
  cancelled_at: unknown;
  created_at: unknown;
  updated_at: unknown;
  published_at: unknown;
};

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

async function tenantForIds(ids: {
  orgId: string;
  userId: string;
}): Promise<Tenant> {
  return {
    orgId: ids.orgId,
    userId: ids.userId,
    role: "member",
    tier: await tenantTier(ids.orgId),
  };
}

async function tenantForEnvelope(envelope: TenantEnvelope): Promise<Tenant> {
  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: "member",
    tier: await tenantTier(envelope.orgId),
  };
}

type TaskStoreOptions = {
  workflow?: ReportWorkflowBinding;
};

export function createReportTaskStore(
  options: TaskStoreOptions = {},
): TaskStore {
  const workflow: ReportWorkflowBinding =
    options.workflow ??
    (env.SALES_REPORT_WORKFLOW as unknown as ReportWorkflowBinding);

  /**
   * Reads one report row for the principal only. A row of another company or
   * another user is treated as missing (RLS hides the company, the
   * created_by filter hides the user).
   */
  async function readRow(
    ids: { orgId: string; userId: string },
    taskId: string,
  ): Promise<TaskReportRow | null> {
    const tenant = await tenantForIds(ids);
    const row = await forTenant(tenant, async (client) => {
      const result = await client.query<TaskReportRow>(selectReport, [
        ids.orgId,
        taskId,
      ]);
      return result.rows[0] ?? null;
    });
    if (!row || row.created_by !== ids.userId) return null;
    return row;
  }

  async function instanceInfo(
    taskId: string,
  ): Promise<WorkflowInstanceInfo | null> {
    try {
      const instance = await workflow.get(taskId);
      return await instance.status();
    } catch {
      // Workflow instance state is kept for a limited time; the report row
      // still answers after that.
      return null;
    }
  }

  async function sendConfirmation(
    taskId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const instance = await workflow.get(taskId);
      await instance.sendEvent({
        type: REPORT_CONFIRM_EVENT,
        payload,
      });
      return true;
    } catch {
      return false;
    }
  }

  async function cancelRun(
    ids: { orgId: string; userId: string },
    taskId: string,
    reason: string,
  ): Promise<void> {
    try {
      const instance = await workflow.get(taskId);
      await instance.terminate?.();
    } catch {
      // Already finished, or its state expired: the row still records it.
    }
    const tenant = await tenantForIds(ids);
    await forTenant(tenant, async (client) => {
      await client.query(markReportCancelled, [ids.orgId, taskId, reason]);
    });
  }

  const base = (row: TaskReportRow) => ({
    taskId: row.report_id,
    createdAt: iso(row.created_at),
    lastUpdatedAt: iso(row.updated_at),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  });

  function shape(row: TaskReportRow, info: WorkflowInstanceInfo | null): DetailedTask {
    const common = base(row);
    const pending = reportPendingInputSchema.safeParse(row.pending_input);
    const cancelled =
      (row.cancelled_at !== null && row.cancelled_at !== undefined) ||
      info?.status === "terminated";

    if (row.status === "published") {
      const summary = row.summary as Record<string, unknown> | null;
      return {
        ...common,
        status: "completed",
        statusMessage: "The report is published.",
        result: {
          content: [
            {
              type: "text",
              text: `The sales report for ${row.year} is published.`,
            },
          ],
          ...(summary ? { structuredContent: summary } : {}),
        },
      };
    }

    if (cancelled && row.status !== "failed") {
      return {
        ...common,
        status: "cancelled",
        statusMessage:
          row.error_reason ?? "The task was cancelled before it finished.",
      };
    }

    if (
      row.status === "failed" ||
      row.status === "refused" ||
      info?.status === "errored"
    ) {
      const message =
        info?.error?.message?.split(/\r?\n/)[0] ??
        row.error_reason ??
        "The report run failed.";
      return {
        ...common,
        status: "failed",
        statusMessage: message,
        error: { code: -32603, message },
      };
    }

    if (info?.status === "complete") {
      const message =
        "The report run ended without recording a result. Start a new report.";
      return {
        ...common,
        status: "failed",
        statusMessage: message,
        error: { code: -32603, message },
      };
    }

    if (pending.success) {
      return {
        ...common,
        status: "input_required",
        statusMessage: "Waiting for your confirmation.",
        inputRequests: { [pending.data.key]: pending.data.request },
      };
    }

    return {
      ...common,
      status: "working",
      statusMessage: row.current_step,
    };
  }

  return {
    async create(params: CreateTaskParams): Promise<Task> {
      const context = taskContextSchema.parse(params.context);
      const ids = parseTaskPrincipal(params.principal);
      if (!ids) {
        throw new Error(
          "A sales report task needs a signed-in user. Connect with your company account and try again.",
        );
      }
      if (
        ids.orgId !== context.envelope.orgId ||
        ids.userId !== context.envelope.userId
      ) {
        throw new Error("The task does not match the signed-in user.");
      }

      const reportId = `report-${crypto.randomUUID()}`;
      const tenant = await tenantForEnvelope(context.envelope);

      await forTenant(tenant, async (client) => {
        await client.query(insertReport, [
          tenant.orgId,
          reportId,
          tenant.userId,
          context.year,
        ]);
      });

      try {
        await workflow.create({
          id: reportId,
          params: {
            envelope: context.envelope,
            reportId,
            year: context.year,
          },
        });
      } catch (error) {
        const reason = `Could not start the report workflow: ${errorMessage(
          error,
        )}. The report was marked failed; try again.`;
        await forTenant(tenant, async (client) => {
          await client.query(markReportFailed, [
            tenant.orgId,
            reportId,
            "start",
            reason,
          ]);
        }).catch(() => {});
        throw new Error(reason);
      }

      const now = new Date().toISOString();
      return {
        taskId: reportId,
        status: "working",
        statusMessage: "queued",
        createdAt: now,
        lastUpdatedAt: now,
        ttlMs: params.ttlMs ?? TASK_TTL_MS,
        ...(params.pollIntervalMs !== undefined
          ? { pollIntervalMs: params.pollIntervalMs }
          : { pollIntervalMs: TASK_POLL_INTERVAL_MS }),
      };
    },

    async get(
      taskId: string,
      access?: TaskAccess,
    ): Promise<DetailedTask | undefined> {
      const ids = parseTaskPrincipal(access?.principal);
      if (!ids) return undefined;
      const row = await readRow(ids, taskId);
      if (!row) return undefined;
      return shape(row, await instanceInfo(taskId));
    },

    async update(
      taskId: string,
      inputResponses: Record<string, Record<string, unknown>>,
      access?: TaskAccess,
    ): Promise<boolean> {
      const ids = parseTaskPrincipal(access?.principal);
      if (!ids) return false;
      const row = await readRow(ids, taskId);
      if (!row) return false;

      // A report that already finished has nothing left to answer.
      if (
        row.status === "published" ||
        row.status === "refused" ||
        row.status === "failed" ||
        (row.cancelled_at !== null && row.cancelled_at !== undefined)
      ) {
        return true;
      }

      const pending = reportPendingInputSchema.safeParse(row.pending_input);
      if (!pending.success) return true;

      const raw = inputResponses[pending.data.key];
      if (!raw) return true;

      const parsed = reportElicitResultSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ProtocolError(
          -32602,
          `inputResponses["${pending.data.key}"] is not a valid elicitation/create result`,
        );
      }

      // Authority at answer time: the user may have been removed while the
      // task waited. Then the task is cancelled instead of continuing.
      const membership = await currentMembership(ids.orgId, ids.userId);
      if (!membership) {
        await cancelRun(
          ids,
          taskId,
          "The user who started the task is no longer a member of this company, so the task was cancelled. A current member can start a new report.",
        );
        return true;
      }

      const accepted =
        parsed.data.action === "accept" &&
        parsed.data.content?.["confirm"] === true;
      const action = accepted
        ? "accept"
        : parsed.data.action === "accept"
          ? "decline"
          : parsed.data.action;

      const sent = await sendConfirmation(taskId, {
        action,
        answeredBy: ids.userId,
        answeredAt: new Date().toISOString(),
      });
      if (!sent) return true;

      const tenant = await tenantForIds(ids);
      await forTenant(tenant, async (client) => {
        await client.query(clearReportPendingInput, [
          ids.orgId,
          taskId,
          ids.userId,
        ]);
      });
      return true;
    },

    async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
      const ids = parseTaskPrincipal(access?.principal);
      if (!ids) return false;
      const row = await readRow(ids, taskId);
      if (!row) return false;

      const terminal =
        row.status === "published" ||
        row.status === "refused" ||
        row.status === "failed";
      if (terminal) return true;

      await cancelRun(ids, taskId, "The task was cancelled by the user.");
      return true;
    },
  };
}

/** The workflow instance type this store uses, for tests that fake it. */
export type { ReportWorkflowInstance };

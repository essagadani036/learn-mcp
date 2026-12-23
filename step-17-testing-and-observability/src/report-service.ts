import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import {
  FINISHED_REPORT_STATUSES,
  REPORT_APPROVAL_EVENT,
  REPORT_CONFIRM_TIMEOUT,
  REPORT_PAGE_SIZE,
  ReportNotFoundError,
  ReportToolError,
  buildReportSummary,
  clearReportPendingInput,
  countReportOrders,
  insertReport,
  markReportCancelled,
  markReportFailed,
  markReportPublished,
  markReportRefused,
  mergeReportPartials,
  partialFromPageRows,
  reportSummarySchema,
  selectReport,
  selectReportPage,
  setReportPendingInput,
  shortReportSummary,
  updateReportProgress,
  upsertReportSummary,
  type ReportApproval,
  type ReportConfirmation,
  type ReportOutcome,
  type ReportPageRow,
  type ReportPartial,
  type ReportPendingInput,
  type ReportShortSummary,
  type ReportStatus,
  type ReportSummary,
  type ReportWorkflowBinding,
  type SalesReportParams,
  type WorkflowInstanceInfo,
} from "./reports";
import {
  currentMembership,
  tenantEnvelope,
  tenantTier,
  type Tenant,
  type TenantEnvelope,
} from "./tenant";

// The services behind the sales report tools and the Workflow's steps. The
// Workflow only ever holds the validated tenant envelope, and every database
// query goes through forTenant (the tenant router and row-level security), so
// one company's run can never read or write another company's rows.

export type StartReportResult = {
  run_id: string;
  year: number;
  status: "queued";
};

export type ReportStatusView = {
  run_id: string;
  year: number;
  status: ReportStatus;
  current_step: string;
  finished: boolean;
  error: string | null;
  summary: ReportShortSummary | null;
  message: string;
};

export type ApproveReportResult = {
  run_id: string;
  status: "approval_sent";
  approved_by: string;
  message: string;
};

type ReportRow = {
  report_id: string;
  created_by: string;
  year: number;
  status: ReportStatus;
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

// The Workflow has no request token, so it rebuilds enough of a Tenant to
// route queries: the company from its saved envelope, and that company's tier
// from the registry. The role here is unused by forTenant; membership is
// checked separately before each consequential write.
async function workflowTenant(envelope: TenantEnvelope): Promise<Tenant> {
  return {
    userId: envelope.userId,
    orgId: envelope.orgId,
    role: "member",
    tier: await tenantTier(envelope.orgId),
  };
}

// ----------------------------- starting a report ---------------------------

/**
 * Records a queued report for the caller's company and starts a Workflow
 * instance whose ID is the run ID. Returns at once: the Workflow does the
 * slow work in durable steps, and get_report_status checks on it.
 */
export async function startSalesReport(
  tenant: Tenant,
  year: number,
  workflow: ReportWorkflowBinding = env.SALES_REPORT_WORKFLOW,
): Promise<StartReportResult> {
  if (!workflow) {
    throw new ReportToolError(
      "The sales report Workflow binding is not configured. Bind SALES_REPORT_WORKFLOW in wrangler.jsonc and redeploy.",
    );
  }

  const reportId = `report-${crypto.randomUUID()}`;
  const envelope = tenantEnvelope(tenant, crypto.randomUUID());

  await forTenant(tenant, async (client) => {
    await client.query(insertReport, [
      tenant.orgId,
      reportId,
      tenant.userId,
      year,
    ]);
  });

  const params: SalesReportParams = { envelope, reportId, year };
  try {
    await workflow.create({ id: reportId, params });
  } catch (error) {
    const reason = `Could not start the report workflow: ${errorMessage(error)}. The report was marked failed; try again.`;
    await forTenant(tenant, async (client) => {
      await client.query(markReportFailed, [
        tenant.orgId,
        reportId,
        "start",
        reason,
      ]);
    }).catch((markError) => {
      console.error(
        `Could not mark report ${reportId} failed after a Workflow error:`,
        markError,
      );
    });
    throw new ReportToolError(reason);
  }

  return { run_id: reportId, year, status: "queued" };
}

// ------------------------------ Workflow steps -----------------------------
// Each of these is called inside a step.do callback. Each is safe to retry:
// page reads and totals are read-only (only the progress update repeats, which
// is an idempotent UPDATE), saving is an upsert keyed by (org_id, report_id),
// and publishing/refusing only moves an open report and never changes a
// finished one.

export async function readReportPageForWorkflow(
  params: SalesReportParams,
  page: number,
  cursor: string,
): Promise<{ partial: ReportPartial; next_cursor: string | null }> {
  const tenant = await workflowTenant(params.envelope);
  const rows = await forTenant(tenant, async (client) => {
    await client.query(updateReportProgress, [
      tenant.orgId,
      params.reportId,
      "running",
      `read orders page ${page}`,
    ]);
    const result = await client.query<ReportPageRow>(selectReportPage, [
      tenant.orgId,
      params.year,
      cursor,
      REPORT_PAGE_SIZE,
    ]);
    return result.rows;
  });

  const partial = partialFromPageRows(rows);
  const nextCursor =
    rows.length === REPORT_PAGE_SIZE ? rows[rows.length - 1]!.order_id : null;
  return { partial, next_cursor: nextCursor };
}

export async function computeReportTotals(
  params: SalesReportParams,
  partials: ReportPartial[],
): Promise<ReportSummary> {
  const tenant = await workflowTenant(params.envelope);
  await forTenant(tenant, async (client) => {
    await client.query(updateReportProgress, [
      tenant.orgId,
      params.reportId,
      "running",
      "compute report totals",
    ]);
  });
  return buildReportSummary(params.year, mergeReportPartials(partials));
}

export type SaveReportResult =
  | { saved: true }
  | { saved: false; outcome: ReportOutcome };

/**
 * Re-checks that the starter is still a member (authority at run time),
 * then saves the finished totals and marks the report awaiting approval.
 */
export async function saveReportReady(
  params: SalesReportParams,
  summary: ReportSummary,
): Promise<SaveReportResult> {
  const membership = await currentMembership(
    params.envelope.orgId,
    params.envelope.userId,
  );
  if (!membership) {
    const outcome = await closeReportRefused(
      params,
      "The user who started the report is no longer a member of this company, so the report was not completed. A current member can start a new report.",
    );
    return { saved: false, outcome };
  }

  const tenant = await workflowTenant(params.envelope);
  await forTenant(tenant, async (client) => {
    await client.query(upsertReportSummary, [
      tenant.orgId,
      params.reportId,
      params.envelope.userId,
      params.year,
      JSON.stringify(summary),
    ]);
  });
  return { saved: true };
}

export async function closeReportRefused(
  params: SalesReportParams,
  reason: string,
): Promise<ReportOutcome> {
  const tenant = await workflowTenant(params.envelope);
  await forTenant(tenant, async (client) => {
    await client.query(markReportRefused, [
      tenant.orgId,
      params.reportId,
      reason,
    ]);
  });
  return {
    run_id: params.reportId,
    status: "refused",
    approved_by: null,
    reason,
  };
}

/**
 * Publishes the report only after re-checking, in the auth database, that the
 * approver is still an admin of the company and the starter is still a member.
 * If either has lost the right, the report ends refused with a clear reason.
 *
 * Idempotent: if a retry runs after the row already moved to its final state,
 * it returns that saved outcome without re-checking or overwriting it.
 */
export async function publishReportRun(
  params: SalesReportParams,
  approval: ReportApproval,
): Promise<ReportOutcome> {
  const tenant = await workflowTenant(params.envelope);
  const existing = await forTenant(tenant, async (client) => {
    const result = await client.query<ReportRow>(selectReport, [
      tenant.orgId,
      params.reportId,
    ]);
    return result.rows[0] ?? null;
  });

  if (!existing) {
    return {
      run_id: params.reportId,
      status: "refused",
      approved_by: null,
      reason:
        "The report record no longer exists, so nothing was published. Start a new report.",
    };
  }

  if (existing.status === "published") {
    return {
      run_id: params.reportId,
      status: "published",
      approved_by: existing.approved_by,
      reason: null,
    };
  }

  if (existing.status === "refused" || existing.status === "failed") {
    return {
      run_id: params.reportId,
      status: "refused",
      approved_by: null,
      reason:
        existing.error_reason ??
        "The report was already closed and was not published.",
    };
  }

  let refusal: string | null = null;

  const approver = await currentMembership(
    params.envelope.orgId,
    approval.approvedBy,
  );
  if (!approver) {
    refusal =
      "The approver is no longer a member of this company, so the report was not published. Start a new report and have a current admin approve it.";
  } else if (approver.role !== "admin") {
    refusal =
      "The approver is no longer an admin of this company, so the report was not published. Start a new report and have a current admin approve it.";
  } else {
    const starter = await currentMembership(
      params.envelope.orgId,
      params.envelope.userId,
    );
    if (!starter) {
      refusal =
        "The user who started the report is no longer a member of this company, so the report was not published. A current member can start a new report.";
    }
  }

  if (refusal !== null) {
    await forTenant(tenant, async (client) => {
      await client.query(markReportRefused, [
        tenant.orgId,
        params.reportId,
        refusal,
      ]);
    });
    return {
      run_id: params.reportId,
      status: "refused",
      approved_by: null,
      reason: refusal,
    };
  }

  await forTenant(tenant, async (client) => {
    await client.query(markReportPublished, [
      tenant.orgId,
      params.reportId,
      approval.approvedBy,
    ]);
  });
  return {
    run_id: params.reportId,
    status: "published",
    approved_by: approval.approvedBy,
    reason: null,
  };
}

// -------------------------- confirming a big report ------------------------
// Before reading a whole year, a report with many orders asks the user to
// confirm through the MCP Tasks input_required flow (step 14). The Workflow
// writes the outstanding elicitation to the report row, waits for the answer
// event, and re-checks authority when it arrives.

export async function countOrdersForReport(
  params: SalesReportParams,
): Promise<number> {
  const tenant = await workflowTenant(params.envelope);
  return forTenant(tenant, async (client) => {
    const result = await client.query<{ order_count: number }>(
      countReportOrders,
      [tenant.orgId, params.year],
    );
    return Number(result.rows[0]?.order_count ?? 0);
  });
}

export async function askReportConfirmation(
  params: SalesReportParams,
  orderCount: number,
): Promise<ReportPendingInput> {
  const pending: ReportPendingInput = {
    key: "confirm_large_report",
    request: {
      method: "elicitation/create",
      params: {
        message: `This report covers ${orderCount} orders in ${params.year}. Reading and totalling them all can take a while. Confirm that you want the full report.`,
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "Build the full report",
              description: "Leave this on to read every order in the year.",
              default: true,
            },
          },
          required: ["confirm"],
        },
      },
    },
    asked_at: new Date().toISOString(),
  };

  const tenant = await workflowTenant(params.envelope);
  await forTenant(tenant, async (client) => {
    await client.query(setReportPendingInput, [
      tenant.orgId,
      params.reportId,
      JSON.stringify(pending),
    ]);
  });
  return pending;
}

export type ConfirmationDecision =
  | { proceed: true }
  | { proceed: false; outcome: ReportOutcome };

/**
 * Applies the answer to the confirmation request. It proceeds only for an
 * explicit accept from the report's starter, who must still be a member. A
 * removed user, a foreign answer, a decline or a timeout closes the report.
 */
export async function applyReportConfirmation(
  params: SalesReportParams,
  answer: ReportConfirmation | null,
): Promise<ConfirmationDecision> {
  if (answer === null) {
    return {
      proceed: false,
      outcome: await closeReportRefused(
        params,
        `No confirmation arrived within ${REPORT_CONFIRM_TIMEOUT}, so the report was not read. Start a new report to try again.`,
      ),
    };
  }

  if (answer.action !== "accept") {
    return {
      proceed: false,
      outcome: await closeReportRefused(
        params,
        `The user ${answer.action === "decline" ? "declined" : "cancelled"} the large report, so it was not read. Start a smaller year or a new report if you change your mind.`,
      ),
    };
  }

  if (answer.answeredBy !== params.envelope.userId) {
    return {
      proceed: false,
      outcome: await closeReportRefused(
        params,
        "The confirmation came from a different user than the one who started the report, so it was not accepted. Start a new report.",
      ),
    };
  }

  const starter = await currentMembership(
    params.envelope.orgId,
    params.envelope.userId,
  );
  if (!starter) {
    const reason =
      "The user who started the report is no longer a member of this company, so the task was cancelled. A current member can start a new report.";
    const tenant = await workflowTenant(params.envelope);
    await forTenant(tenant, async (client) => {
      await client.query(markReportCancelled, [
        tenant.orgId,
        params.reportId,
        reason,
      ]);
    });
    return {
      proceed: false,
      outcome: {
        run_id: params.reportId,
        status: "refused",
        approved_by: null,
        reason,
      },
    };
  }

  const tenant = await workflowTenant(params.envelope);
  await forTenant(tenant, async (client) => {
    await client.query(clearReportPendingInput, [
      tenant.orgId,
      params.reportId,
      params.envelope.userId,
    ]);
  });
  return { proceed: true };
}

// ------------------------------ status tool --------------------------------

function plainWorkflowError(error: WorkflowInstanceInfo["error"]): string {
  const message = error?.message?.trim();
  if (!message) return "The workflow stopped with an error.";
  // Keep the first line short: the model needs a plain reason, not a stack.
  const line = message.split(/\r?\n/)[0] ?? message;
  return line.length > 300 ? `${line.slice(0, 300)}...` : line;
}

function shapeReportStatus(
  row: ReportRow,
  instance: WorkflowInstanceInfo | null,
): ReportStatusView {
  let status: ReportStatus = row.status;
  let error: string | null = row.error_reason;
  const currentStep = row.current_step;
  const cancelled = row.cancelled_at !== null && row.cancelled_at !== undefined;

  if (!FINISHED_REPORT_STATUSES.has(status) && instance !== null) {
    if (instance.status === "errored") {
      status = "failed";
      error = plainWorkflowError(instance.error);
    } else if (instance.status === "terminated") {
      status = "failed";
      error = "The report run was terminated before it finished.";
    } else if (instance.status === "complete") {
      // A completed workflow always records published or refused first; if
      // that record is missing, fail plainly rather than claim success.
      status = "failed";
      error = "The report run ended without recording a result.";
    }
  }

  const finished = FINISHED_REPORT_STATUSES.has(status);
  let summary: ReportShortSummary | null = null;
  let message: string;

  if (status === "published") {
    const parsed = reportSummarySchema.safeParse(row.summary);
    summary = parsed.success ? shortReportSummary(parsed.data) : null;
    message = summary
      ? `Report ${row.report_id} for ${row.year} is published. Total revenue ${summary.total_revenue} across ${summary.total_orders} order(s) and ${summary.total_units} unit(s).`
      : `Report ${row.report_id} for ${row.year} is published.`;
  } else if (status === "refused") {
    message = cancelled
      ? `Report ${row.report_id} for ${row.year} was cancelled and was not published: ${error ?? "no reason recorded"}. Start a new report with start_sales_report.`
      : `Report ${row.report_id} for ${row.year} was refused and was not published: ${error ?? "no reason recorded"}. Start a new report with start_sales_report.`;
  } else if (status === "failed") {
    message = `Report ${row.report_id} for ${row.year} failed at step "${currentStep}": ${error ?? "unknown error"}. Start a new report with start_sales_report.`;
  } else if (status === "awaiting_approval") {
    message = `Report ${row.report_id} for ${row.year} is ready and waiting for an admin to approve it. An admin can call approve_report with run_id ${row.report_id}.`;
  } else if (status === "queued") {
    message = `Report ${row.report_id} for ${row.year} is queued to start. Call get_report_status again shortly.`;
  } else {
    message = `Report ${row.report_id} for ${row.year} is still running at step "${currentStep}". Call get_report_status again shortly.`;
  }

  return {
    run_id: row.report_id,
    year: row.year,
    status,
    current_step: currentStep,
    finished,
    error,
    summary: status === "published" ? summary : null,
    message,
  };
}

/**
 * Reads one report run from the signed-in user's company. A run ID from
 * another company finds no row (RLS and the explicit org_id filter both hide
 * it) and returns null before the Workflow is consulted.
 */
export async function getReportStatus(
  tenant: Tenant,
  runId: string,
  workflow: ReportWorkflowBinding | undefined = env.SALES_REPORT_WORKFLOW,
): Promise<ReportStatusView | null> {
  const row = await forTenant(tenant, async (client) => {
    const result = await client.query<ReportRow>(selectReport, [
      tenant.orgId,
      runId,
    ]);
    return result.rows[0] ?? null;
  });
  if (!row) return null;

  let instance: WorkflowInstanceInfo | null = null;
  try {
    if (workflow) {
      const handle = await workflow.get(runId);
      instance = await handle.status();
    }
  } catch {
    // Instance state is kept for a limited time (3 days on the free plan);
    // the report row still answers after that.
    instance = null;
  }

  return shapeReportStatus(row, instance);
}

// ------------------------------ approval tool ------------------------------

/**
 * Sends the approval event to the caller's company's run. Only an admin may
 * call it; the publish step re-checks that the approver is still an admin
 * right before publishing.
 */
export async function approveReport(
  tenant: Tenant,
  runId: string,
  workflow: ReportWorkflowBinding = env.SALES_REPORT_WORKFLOW,
): Promise<ApproveReportResult> {
  if (tenant.role !== "admin") {
    throw new ReportToolError(
      "You need the admin role in this company to approve a report (403 Forbidden). Ask a company admin.",
    );
  }
  if (!workflow) {
    throw new ReportToolError(
      "The sales report Workflow binding is not configured. Bind SALES_REPORT_WORKFLOW in wrangler.jsonc and redeploy.",
    );
  }

  const row = await forTenant(tenant, async (client) => {
    const result = await client.query<ReportRow>(selectReport, [
      tenant.orgId,
      runId,
    ]);
    return result.rows[0] ?? null;
  });
  if (!row) {
    throw new ReportNotFoundError(
      `No report found with ID ${runId} for your company. Check the run_id returned by start_sales_report.`,
    );
  }

  if (row.status === "published") {
    throw new ReportToolError(`Report ${runId} is already published.`);
  }
  if (row.status === "refused" || row.status === "failed") {
    throw new ReportToolError(
      `Report ${runId} has already ended (${row.status}${
        row.error_reason ? `: ${row.error_reason}` : ""
      }). Start a new report with start_sales_report.`,
    );
  }

  try {
    const instance = await workflow.get(runId);
    const info = await instance.status();
    if (
      info.status === "errored" ||
      info.status === "terminated" ||
      info.status === "complete"
    ) {
      throw new ReportToolError(
        `Report ${runId} is no longer waiting for approval (workflow status: ${info.status}). Check get_report_status or start a new report.`,
      );
    }
    await instance.sendEvent({
      type: REPORT_APPROVAL_EVENT,
      payload: {
        approvedBy: tenant.userId,
        approvedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    if (error instanceof ReportToolError) throw error;
    throw new ReportToolError(
      `Could not send the approval for report ${runId}: ${errorMessage(error)}. Check the run_id with get_report_status and try again.`,
    );
  }

  return {
    run_id: runId,
    status: "approval_sent",
    approved_by: tenant.userId,
    message: `Approval sent for report ${runId}. The publish step re-checks that you are still an admin and the starter is still a member before publishing. Call get_report_status to confirm it is published.`,
  };
}

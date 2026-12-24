import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { withSpan } from "./observability";
import {
  ImportStartError,
  MAX_FAILED_ROWS_IN_STATUS,
  chunkRows,
  countFailedImportReasons,
  findImportRow,
  findImportedOrder,
  importQueueMessageSchema,
  insertImport,
  insertImportRowDone,
  insertImportRowFailed,
  insertImportedOrder,
  markImportQueueFailed,
  parseOrdersCsv,
  refreshImportProgress,
  refuseImport,
  selectFailedImportRows,
  selectImportForUpdate,
  selectImportStatus,
  validateImportRowFields,
  type ImportCsvRow,
  type ImportQueuePayload,
} from "./imports";
import {
  findCustomerByEmail,
  findProductByName,
  insertOrderItem,
  nextOrderId,
} from "./orders";
import {
  currentMembership,
  tenantEnvelope,
  tenantTier,
  type Role,
  type Tenant,
  type TenantEnvelope,
} from "./tenant";
import {
  consumeEventDeadLetter,
  consumeEventMessage,
} from "./events";
import { resourceName } from "./names";

// Queue messages are plain structured-clone objects, so validate their whole
// shape when consuming. The producer side and the two consumers live here so
// the tool and the Worker's queue() handler share one description of the work.

export type ImportQueueProducer = {
  sendBatch(
    messages: Array<{ body: ImportQueuePayload }>,
  ): Promise<unknown>;
};

const TERMINAL_STATUSES = new Set(["completed", "refused", "failed"]);

// Cloudflare Queues allows 128 KB per message and 256 KB per sendBatch call.
// Keep a margin for serialization differences.
const MAX_MESSAGE_BYTES = 110_000;
const MAX_SEND_BATCH_BYTES = 220_000;
const MAX_SEND_BATCH_MESSAGES = 100;

// Roles that may create orders, and therefore may import them: members can
// already call create_order and submit_draft. Custom or read-only roles (for
// example "viewer") are refused.
const IMPORT_ROLES = new Set(["member", "admin", "owner"]);

export function canImportOrders(rawRole: string): boolean {
  return IMPORT_ROLES.has(rawRole);
}

type ImportRowRecord = {
  import_id: string;
  created_by: string;
  status: string;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  status_reason: string | null;
};

type ImportFailureRow = { row_number: number; reason: string };
type ImportReasonCount = { reason: string; count: number };

export type ImportStatusView = {
  import_id: string;
  status: "queued" | "processing" | "completed" | "refused" | "failed";
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  remaining_rows: number;
  finished: boolean;
  status_reason: string | null;
  failed_rows: ImportFailureRow[];
  failed_rows_truncated: boolean;
  failed_reasons: ImportReasonCount[];
  message: string;
};

export type StartImportResult = {
  import_id: string;
  status: "queued";
  total_rows: number;
  batches: number;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

const encoder = new TextEncoder();

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

// ----------------------------- starting an import ---------------------------

/**
 * Turns parsed rows into queue messages: batches of at most 50 rows, wrapped
 * in the tenant envelope. A batch whose JSON would exceed the queue's 128 KB
 * message limit is split further, so the cap is "at most 50 rows".
 */
export function planImportMessages(
  envelope: TenantEnvelope,
  importId: string,
  rows: ImportCsvRow[],
): ImportQueuePayload[] {
  const batches: ImportCsvRow[][] = [];

  const fit = (candidate: ImportCsvRow[]): void => {
    if (candidate.length === 0) return;
    const probe: ImportQueuePayload = {
      envelope,
      importId,
      batchNumber: 0,
      rows: candidate,
    };
    if (candidate.length === 1 || jsonBytes(probe) <= MAX_MESSAGE_BYTES) {
      batches.push(candidate);
      return;
    }
    const middle = Math.ceil(candidate.length / 2);
    fit(candidate.slice(0, middle));
    fit(candidate.slice(middle));
  };

  for (const chunk of chunkRows(rows)) fit(chunk);

  return batches.map((batchRows, index) => ({
    envelope,
    importId,
    batchNumber: index + 1,
    rows: batchRows,
  }));
}

async function sendMessages(
  queue: ImportQueueProducer,
  messages: ImportQueuePayload[],
): Promise<void> {
  // Queue.sendBatch takes at most 100 messages and 256 KB in total.
  let group: ImportQueuePayload[] = [];
  let groupBytes = 0;

  const flush = async (): Promise<void> => {
    if (group.length === 0) return;
    await queue.sendBatch(group.map((body) => ({ body })));
    group = [];
    groupBytes = 0;
  };

  for (const message of messages) {
    const bytes = jsonBytes(message);
    if (
      group.length > 0 &&
      (group.length >= MAX_SEND_BATCH_MESSAGES ||
        groupBytes + bytes > MAX_SEND_BATCH_BYTES)
    ) {
      await flush();
    }
    group.push(message);
    groupBytes += bytes;
  }
  await flush();
}

/**
 * Validates the CSV's structure, records the import in Neon, queues batches of
 * rows wrapped in the tenant envelope and returns at once. Row-level checks
 * run in the consumer.
 */
export async function startOrderImport(
  tenant: Tenant,
  csv: string,
  queue: ImportQueueProducer = env.ORDER_IMPORTS,
): Promise<StartImportResult> {
  const rows = parseOrdersCsv(csv);
  const importId = `imp_${crypto.randomUUID()}`;
  const envelope = tenantEnvelope(tenant, crypto.randomUUID());
  const messages = planImportMessages(envelope, importId, rows);

  await forTenant(tenant, async (client) => {
    await client.query(insertImport, [
      tenant.orgId,
      importId,
      tenant.userId,
      rows.length,
    ]);
  });

  try {
    await sendMessages(queue, messages);
  } catch (error) {
    const reason = `Could not queue the import: ${errorMessage(error)}. The import was marked failed; start it again to retry.`;
    await forTenant(tenant, async (client) => {
      await client.query(markImportQueueFailed, [
        tenant.orgId,
        importId,
        reason,
      ]);
    }).catch((markError) => {
      console.error(
        `Could not mark import ${importId} failed after a queue error:`,
        markError,
      );
    });
    throw new ImportStartError(reason);
  }

  return {
    import_id: importId,
    status: "queued",
    total_rows: rows.length,
    batches: messages.length,
  };
}

// ------------------------------ reading status ------------------------------

function shorten(value: string, limit = 80): string {
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function describeFailureRows(
  rowsFailed: number,
  failedRows: ImportFailureRow[],
  truncated: boolean,
  reasons: ImportReasonCount[],
): string {
  if (rowsFailed === 0) return "";
  const listed = failedRows
    .map((row) => `row ${row.row_number}: ${row.reason}`)
    .join("; ");
  if (!truncated) return ` Failed rows: ${listed}.`;

  const topReasons = reasons
    .map((reason) => `${reason.count} x "${shorten(reason.reason)}"`)
    .join("; ");
  return ` Showing the first ${failedRows.length} of ${rowsFailed} failed rows. Top reasons: ${topReasons}. Sample: ${listed}.`;
}

/**
 * Reads one import started by the signed-in user. Another user (even in the
 * same company) or another company gets null, never the row. Failures are
 * capped at 10 listed rows with top reason counts when there are more.
 */
export async function getOrderImportStatus(
  tenant: Tenant,
  importId: string,
): Promise<ImportStatusView | null> {
  const data = await forTenant(tenant, async (client) => {
    const result = await client.query<ImportRowRecord>(selectImportStatus, [
      tenant.orgId,
      importId,
      tenant.userId,
    ]);
    const row = result.rows[0];
    if (!row) return null;

    let failedRows: ImportFailureRow[] = [];
    let truncated = false;
    let reasons: ImportReasonCount[] = [];

    if (row.rows_failed > 0) {
      const failed = await client.query<ImportFailureRow>(
        selectFailedImportRows,
        [tenant.orgId, importId],
      );
      truncated = failed.rows.length > MAX_FAILED_ROWS_IN_STATUS;
      failedRows = failed.rows
        .slice(0, MAX_FAILED_ROWS_IN_STATUS)
        .map((failedRow) => ({
          row_number: Number(failedRow.row_number),
          reason: String(failedRow.reason ?? "Unknown error"),
        }));

      if (truncated) {
        const counts = await client.query<ImportReasonCount>(
          countFailedImportReasons,
          [tenant.orgId, importId],
        );
        reasons = counts.rows.map((count) => ({
          reason: String(count.reason ?? "Unknown error"),
          count: Number(count.count),
        }));
      }
    }

    return {
      row,
      failedRows,
      truncated,
      reasons,
    };
  });

  if (!data) return null;

  const { row } = data;
  const status = row.status as ImportStatusView["status"];
  const totalRows = Number(row.total_rows);
  const rowsDone = Number(row.rows_done);
  const rowsFailed = Number(row.rows_failed);
  const remainingRows = Math.max(0, totalRows - rowsDone - rowsFailed);
  const finished = TERMINAL_STATUSES.has(status);
  const statusReason = row.status_reason ?? null;

  let message: string;
  if (status === "refused") {
    message = `Import ${importId} was refused: ${statusReason ?? "no reason recorded"}. ${rowsDone} row(s) were imported, ${rowsFailed} failed and ${remainingRows} were not imported.`;
  } else if (status === "failed") {
    message = `Import ${importId} failed: ${statusReason ?? "no reason recorded"}. ${rowsDone} row(s) were imported and ${rowsFailed} failed.`;
  } else if (status === "completed") {
    message = `Import ${importId} finished: ${rowsDone} of ${totalRows} row(s) imported, ${rowsFailed} failed.`;
  } else {
    message = `Import ${importId} is still running in the background: ${rowsDone} of ${totalRows} row(s) done, ${rowsFailed} failed, ${remainingRows} waiting. Call get_import_status again shortly.`;
  }

  message += describeFailureRows(
    rowsFailed,
    data.failedRows,
    data.truncated,
    data.reasons,
  );

  return {
    import_id: importId,
    status,
    total_rows: totalRows,
    rows_done: rowsDone,
    rows_failed: rowsFailed,
    remaining_rows: remainingRows,
    finished,
    status_reason: statusReason,
    failed_rows: data.failedRows,
    failed_rows_truncated: data.truncated,
    failed_reasons: data.reasons,
    message,
  };
}

// ----------------------------- queue consumers ------------------------------

/** The company/user from the envelope, with the tier looked up fresh. */
async function tenantForEnvelope(
  envelope: TenantEnvelope,
  role: Role,
): Promise<Tenant> {
  return {
    userId: envelope.userId,
    orgId: envelope.orgId,
    role,
    tier: await tenantTier(envelope.orgId),
  };
}

/**
 * Processes one order-import message and says whether the queue should
 * acknowledge it.
 *
 * Deterministic problems never throw: a malformed message, an import that
 * does not belong to this company/user, an already finished or refused import,
 * and a row that fails validation or references an unknown customer/product
 * are all acknowledged with the reason recorded where a person can see it.
 * Only infrastructure errors (D1, Hyperdrive or Postgres failures) return
 * "retry", so the queue retries the message and every completed row is already
 * idempotent.
 */
export async function consumeImportMessage(
  body: unknown,
): Promise<"ack" | "retry"> {
  const parsed = importQueueMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error(
      "Acknowledging malformed order-import queue message:",
      parsed.error.message,
    );
    return "ack";
  }

  const message = parsed.data;
  const envelope: TenantEnvelope = { ...message.envelope };
  const { orgId, userId } = envelope;

  try {
    const membership = await currentMembership(orgId, userId);
    const tenant = await tenantForEnvelope(
      envelope,
      membership?.role ?? "member",
    );

    await forTenant(tenant, async (client) => {
      // Lock the import row for this batch so two deliveries of the same
      // import's batches take turns updating its status and counters.
      const result = await client.query<ImportRowRecord>(
        selectImportForUpdate,
        [orgId, message.importId],
      );
      const importRow = result.rows[0];

      // The import must exist in this company (RLS also enforces that) and
      // belong to the user in the envelope. Anything else cannot be written.
      if (!importRow || importRow.created_by !== userId) {
        console.error(
          `Acknowledging order-import message for import ${message.importId}: it does not belong to user ${userId} in company ${orgId}.`,
        );
        return;
      }

      if (TERMINAL_STATUSES.has(importRow.status)) {
        // Duplicate delivery, or the import was already refused or failed.
        return;
      }

      if (membership === null || !canImportOrders(membership.rawRole)) {
        const reason =
          membership === null
            ? "The user who started this import is no longer a member of this company, so the remaining rows were not imported."
            : `The user's current role "${shorten(membership.rawRole, 60)}" may not import orders, so the remaining rows were not imported.`;
        await client.query(refuseImport, [orgId, message.importId, reason, userId]);
        return;
      }

      const today = new Date().toISOString().slice(0, 10);

      for (const row of message.rows) {
        // A retried message skips rows an earlier delivery already recorded.
        const existing = await client.query(findImportRow, [
          orgId,
          message.importId,
          row.row_number,
        ]);
        if (existing.rows.length > 0) continue;

        const validation = validateImportRowFields(row, today);
        if (!validation.ok) {
          await client.query(insertImportRowFailed, [
            orgId,
            message.importId,
            row.row_number,
            validation.reason,
          ]);
          continue;
        }

        const value = validation.value;

        const customer = (
          await client.query<{ customer_id: number; name: string }>(
            findCustomerByEmail,
            [orgId, value.customerEmail],
          )
        ).rows[0];
        if (!customer) {
          await client.query(insertImportRowFailed, [
            orgId,
            message.importId,
            row.row_number,
            `No customer with the email "${shorten(value.customerEmail)}" in this company. Check the email and import the row again.`,
          ]);
          continue;
        }

        const product = (
          await client.query<{
            product_id: number;
            name: string;
            list_price: string;
          }>(findProductByName, [orgId, value.productName])
        ).rows[0];
        if (!product) {
          await client.query(insertImportRowFailed, [
            orgId,
            message.importId,
            row.row_number,
            `No product named "${shorten(value.productName, 100)}" in this company. Use the exact name from the catalog and import the row again.`,
          ]);
          continue;
        }

        const orderId = (
          await client.query<{ order_id: string }>(nextOrderId, [orgId])
        ).rows[0]?.order_id;
        if (!orderId) throw new Error("Could not allocate an order ID.");

        const inserted = await client.query<{ order_id: string }>(
          insertImportedOrder,
          [
            orgId,
            orderId,
            customer.customer_id,
            value.orderedAt,
            message.importId,
            row.row_number,
          ],
        );

        if (inserted.rows.length === 0) {
          // Another delivery of this message saved this row's order first.
          // Keep the order that exists and record it; never add a second one.
          const existingOrder = await client.query<{ order_id: string }>(
            findImportedOrder,
            [orgId, message.importId, row.row_number],
          );
          const existingOrderId = existingOrder.rows[0]?.order_id;
          if (existingOrderId !== undefined) {
            await client.query(insertImportRowDone, [
              orgId,
              message.importId,
              row.row_number,
              existingOrderId,
            ]);
          }
          continue;
        }

        const savedOrderId = inserted.rows[0]!.order_id;
        await client.query(insertOrderItem, [
          orgId,
          savedOrderId,
          product.product_id,
          value.quantity,
          product.list_price,
        ]);
        await client.query(insertImportRowDone, [
          orgId,
          message.importId,
          row.row_number,
          savedOrderId,
        ]);
      }

      await client.query(refreshImportProgress, [orgId, message.importId]);
    });

    return "ack";
  } catch (error) {
    console.error(
      `Order-import message for import ${message.importId} (batch ${message.batchNumber}) failed and will be retried:`,
      error,
    );
    return "retry";
  }
}

/**
 * The Worker's queue() handler: validates each message's body, runs the
 * matching consumer (dead-letter queue or the main imports queue) and
 * acknowledges or retries that message. One bad message never stops the rest
 * of the batch.
 */
export async function handleQueueBatch(
  batch: MessageBatch<unknown>,
): Promise<void> {
  // One span per message: a queue consumer runs outside any request, so this
  // is where a redelivered or failed message becomes visible in a trace.
  // Attributes are names and IDs, never a message body (it holds CSV rows).
  const consumeOne = (
    message: Message<unknown>,
    consume: () => Promise<"ack" | "retry">,
  ): Promise<"ack" | "retry"> =>
    withSpan(
      "queue.message",
      {
        "messaging.system": "cloudflare_queues",
        "messaging.destination.name": batch.queue,
        "messaging.message.id": message.id,
        "messaging.message.body.size": jsonBytes(message.body),
      },
      async () => {
        const outcome = await consume();
        if (outcome === "retry") message.retry();
        else message.ack();
        return outcome;
      },
    );

  // The Events queues (step 15) share this Worker's queue handler. Each event
  // message carries its tenant envelope and is re-checked before delivery.
  // Names are per environment (src/names.ts), so staging only ever reads the
  // staging queues.
  const eventsQueue = resourceName(env, "events");
  const eventsDlq = resourceName(env, "events-dlq");
  if (batch.queue === eventsQueue || batch.queue === eventsDlq) {
    const isDeadLetter = batch.queue === eventsDlq;
    for (const message of batch.messages) {
      await consumeOne(message, () =>
        isDeadLetter
          ? consumeEventDeadLetter(message.body)
          : consumeEventMessage(message.body),
      );
    }
    return;
  }

  const isDeadLetter =
    batch.queue === resourceName(env, "order-imports-dlq");

  for (const message of batch.messages) {
    await consumeOne(message, () =>
      isDeadLetter
        ? consumeDeadLetterMessage(message.body)
        : consumeImportMessage(message.body),
    );
  }
}

/**
 * Consumes a dead-lettered batch. Its rows can never be imported by retrying,
 * so they are recorded as failed with a reason; progress is refreshed so an
 * import whose messages ran out of retries finishes instead of waiting
 * forever. If the database is briefly unavailable the DLQ message retries.
 */
export async function consumeDeadLetterMessage(
  body: unknown,
): Promise<"ack" | "retry"> {
  const parsed = importQueueMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error(
      "Acknowledging malformed order-import dead-letter message:",
      parsed.error.message,
    );
    return "ack";
  }

  const message = parsed.data;
  const envelope: TenantEnvelope = { ...message.envelope };
  const { orgId, userId } = envelope;

  try {
    const tenant = await tenantForEnvelope(envelope, "member");
    await forTenant(tenant, async (client) => {
      const result = await client.query<ImportRowRecord>(
        selectImportForUpdate,
        [orgId, message.importId],
      );
      const importRow = result.rows[0];
      if (!importRow || importRow.created_by !== userId) {
        console.error(
          `Acknowledging dead-letter message for import ${message.importId}: it does not belong to user ${userId} in company ${orgId}.`,
        );
        return;
      }

      // A refused or failed import already has a terminal reason; do not
      // replace it. Completed imports keep their done rows: the insert below
      // does nothing for rows already recorded.
      if (importRow.status === "refused" || importRow.status === "failed") {
        return;
      }

      const reason = `Not imported: batch ${message.batchNumber} ran out of retries, so this row was set aside. Import it again in a new import, or check the server logs.`;
      for (const row of message.rows) {
        await client.query(insertImportRowFailed, [
          orgId,
          message.importId,
          row.row_number,
          reason,
        ]);
      }
      await client.query(refreshImportProgress, [orgId, message.importId]);
    });

    return "ack";
  } catch (error) {
    console.error(
      `Dead-letter message for import ${message.importId} (batch ${message.batchNumber}) failed and will be retried:`,
      error,
    );
    return "retry";
  }
}

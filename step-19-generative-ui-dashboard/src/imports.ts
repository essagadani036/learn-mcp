import { z } from "zod";
import type { TenantEnvelope } from "./tenant";

// Background order imports. The tool parses CSV text into rows, records an
// import in Neon and sends batches of rows to Cloudflare Queues. The Worker's
// queue consumer validates each row, writes valid orders and records every
// row's outcome, keyed by import ID and row number so retries are safe.

export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-19-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-19-order-imports-dlq";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 2_000;
export const MAX_CELL_CHARS = 1_000;
export const MAX_FAILED_ROWS_IN_STATUS = 10;

/** A validation error in the CSV's structure or queue send setup; safe to show the model. */
export class CsvImportError extends Error {}
export class ImportStartError extends Error {}

export const IMPORT_CSV_HEADER = [
  "customer_email",
  "product_name",
  "quantity",
  "ordered_at",
] as const;

export type ImportCsvRow = {
  /** The CSV line, where the header is row 1. */
  row_number: number;
  customer_email: string;
  product_name: string;
  quantity: string;
  ordered_at: string;
};

export type ImportQueueMessage = {
  envelope: TenantEnvelope;
  importId: string;
  batchNumber: number;
  rows: ImportCsvRow[];
};

// Queue messages arrive from outside the request that made them, so validate
// the whole shape before trusting any field. Length limits are wide enough
// that a bad cell is still recorded as a failed row instead of rejecting the
// whole message.
export const importQueueMessageSchema = z
  .object({
    envelope: z
      .object({
        orgId: z.string().min(1).max(200),
        userId: z.string().min(1).max(200),
        requestId: z.string().min(1).max(200),
      })
      .strict(),
    importId: z.string().min(1).max(100),
    batchNumber: z.number().int().min(1),
    rows: z
      .array(
        z
          .object({
            row_number: z.number().int().min(1),
            customer_email: z.string().max(MAX_IMPORT_CSV_CHARS),
            product_name: z.string().max(MAX_IMPORT_CSV_CHARS),
            quantity: z.string().max(MAX_IMPORT_CSV_CHARS),
            ordered_at: z.string().max(MAX_IMPORT_CSV_CHARS),
          })
          .strict(),
      )
      .min(1)
      .max(IMPORT_BATCH_SIZE),
  })
  .strict();

export type ImportQueuePayload = z.infer<typeof importQueueMessageSchema>;

export const bulkImportInput = z
  .object({
    csv: z
      .string()
      .min(1, "Send the CSV text, including the header row.")
      .max(
        MAX_IMPORT_CSV_CHARS,
        `The CSV is too large: the limit is ${MAX_IMPORT_CSV_CHARS} characters. Split it into smaller files and import them one at a time.`,
      )
      .describe(
        "The whole CSV as text, with the header row customer_email,product_name,quantity,ordered_at.",
      ),
  })
  .strict();

export const importStatusInput = z
  .object({
    import_id: z
      .string()
      .trim()
      .min(1, "Use the import_id that bulk_import_orders returned.")
      .max(100)
      .describe("The import ID returned by bulk_import_orders."),
  })
  .strict();

// ------------------------------- CSV parsing ------------------------------

type CsvRecord = { cells: string[]; line: number };

function parseCsvRecords(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let closedQuote = false;
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  let index = 0;

  const pushField = () => {
    cells.push(field);
    field = "";
    quoted = false;
    closedQuote = false;
  };

  const pushRecord = () => {
    pushField();
    records.push({ cells, line: recordLine });
    cells = [];
  };

  while (index < text.length) {
    const char = text[index]!;

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        closedQuote = true;
        index += 1;
        continue;
      }
      if (char === "\r") {
        if (text[index + 1] === "\n") {
          field += "\r\n";
          index += 2;
        } else {
          field += "\r";
          index += 1;
        }
        line += 1;
        continue;
      }
      if (char === "\n") line += 1;
      field += char;
      index += 1;
      continue;
    }

    if (closedQuote) {
      if (char === "," || char === "\r" || char === "\n") {
        closedQuote = false;
      } else if (char === " " || char === "\t") {
        index += 1;
        continue;
      } else {
        throw new CsvImportError(
          `CSV row ${line}: unexpected text after a closing quote. Put a comma after the quoted value or wrap the whole value in quotes.`,
        );
      }
    }

    if (char === '"' && field.length === 0 && !quoted) {
      inQuotes = true;
      quoted = true;
      index += 1;
      continue;
    }

    if (char === '"') {
      throw new CsvImportError(
        `CSV row ${line}: a quote appeared inside an unquoted value. Wrap the whole value in quotes and double any quote inside it.`,
      );
    }

    if (char === ",") {
      pushField();
      index += 1;
      continue;
    }

    if (char === "\r" || char === "\n") {
      if (char === "\r" && text[index + 1] === "\n") index += 2;
      else index += 1;
      pushRecord();
      line += 1;
      recordLine = line;
      continue;
    }

    field += char;
    index += 1;
  }

  if (inQuotes) {
    throw new CsvImportError(
      `CSV row ${recordLine}: a quoted value is missing its closing quote.`,
    );
  }

  // A final row without a trailing newline.
  if (field.length > 0 || cells.length > 0 || quoted) {
    pushRecord();
  }

  return records;
}

/**
 * Parses and checks the CSV's structure: size, header, column count and row
 * count. Row-level problems (unknown customer, bad quantity, bad date) are
 * left for the queue consumer to report as failed rows.
 */
export function parseOrdersCsv(csv: string): ImportCsvRow[] {
  if (csv.length > MAX_IMPORT_CSV_CHARS) {
    throw new CsvImportError(
      `The CSV is ${csv.length} characters; the limit is ${MAX_IMPORT_CSV_CHARS}. Split it into smaller files and import them one at a time.`,
    );
  }

  const text = csv.startsWith("\uFEFF") ? csv.slice(1) : csv;
  if (text.trim().length === 0) {
    throw new CsvImportError(
      `The CSV is empty. The first row must be the header: ${IMPORT_CSV_HEADER.join(",")}.`,
    );
  }

  const records = parseCsvRecords(text);
  const headerRecord = records[0];
  if (!headerRecord) {
    throw new CsvImportError(
      `The CSV is empty. The first row must be the header: ${IMPORT_CSV_HEADER.join(",")}.`,
    );
  }

  const header = headerRecord.cells.map((cell) => cell.trim().toLowerCase());
  if (
    header.length !== IMPORT_CSV_HEADER.length ||
    header.some((cell, index) => cell !== IMPORT_CSV_HEADER[index])
  ) {
    throw new CsvImportError(
      `The CSV header is "${headerRecord.cells.join(",")}"; it must be exactly: ${IMPORT_CSV_HEADER.join(",")}.`,
    );
  }

  const rows: ImportCsvRow[] = [];
  for (const record of records.slice(1)) {
    if (record.cells.every((cell) => cell.trim() === "")) continue;

    if (record.cells.length !== IMPORT_CSV_HEADER.length) {
      throw new CsvImportError(
        `CSV row ${record.line} has ${record.cells.length} column(s); expected ${IMPORT_CSV_HEADER.length}: ${IMPORT_CSV_HEADER.join(",")}.`,
      );
    }

    if (record.cells.some((cell) => cell.length > MAX_CELL_CHARS)) {
      throw new CsvImportError(
        `CSV row ${record.line} has a value longer than ${MAX_CELL_CHARS} characters. Shorten it and try again.`,
      );
    }

    if (rows.length >= MAX_IMPORT_ROWS) {
      throw new CsvImportError(
        `The CSV has more than ${MAX_IMPORT_ROWS} data rows; the limit is ${MAX_IMPORT_ROWS}. Split it into smaller files and import them one at a time.`,
      );
    }

    rows.push({
      row_number: record.line,
      customer_email: record.cells[0]!.trim(),
      product_name: record.cells[1]!.trim(),
      quantity: record.cells[2]!.trim(),
      ordered_at: record.cells[3]!.trim(),
    });
  }

  if (rows.length === 0) {
    throw new CsvImportError(
      "The CSV has a header but no data rows. Add at least one order row.",
    );
  }

  return rows;
}

export function chunkRows(rows: ImportCsvRow[]): ImportCsvRow[][] {
  const batches: ImportCsvRow[][] = [];
  for (let start = 0; start < rows.length; start += IMPORT_BATCH_SIZE) {
    batches.push(rows.slice(start, start + IMPORT_BATCH_SIZE));
  }
  return batches;
}

// ------------------------------ row validation ----------------------------

export type ValidatedImportRow = {
  customerEmail: string;
  productName: string;
  quantity: number;
  orderedAt: string;
};

export type ImportRowValidation =
  | { ok: true; value: ValidatedImportRow }
  | { ok: false; reason: string };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Failure reasons are stored and returned by get_import_status, so keep them
// short even when a cell holds a long value.
function shorten(value: string, limit = 80): string {
  const trimmed = value.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}...` : trimmed;
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Checks a row's values without touching the database. Customer and product
 * existence are checked in the consumer transaction.
 */
export function validateImportRowFields(
  row: ImportCsvRow,
  today = new Date().toISOString().slice(0, 10),
): ImportRowValidation {
  const email = row.customer_email.trim().toLowerCase();
  if (email.length === 0 || email.length > 200 || !EMAIL_PATTERN.test(email)) {
    return {
      ok: false,
      reason: `The customer email "${shorten(row.customer_email)}" is not valid.`,
    };
  }

  const productName = row.product_name.trim();
  if (productName.length === 0 || productName.length > 100) {
    return {
      ok: false,
      reason:
        "The product name is empty or longer than 100 characters. Use an exact product name from your catalog.",
    };
  }

  const quantityText = row.quantity.trim();
  if (!/^\d{1,3}$/.test(quantityText)) {
    return {
      ok: false,
      reason: `The quantity "${shorten(row.quantity)}" must be a whole number from 1 to 100.`,
    };
  }
  const quantity = Number(quantityText);
  if (quantity < 1 || quantity > 100) {
    return {
      ok: false,
      reason: `The quantity "${shorten(row.quantity)}" must be a whole number from 1 to 100.`,
    };
  }

  const dateText = row.ordered_at.trim();
  if (dateText.length > 0 && !isRealDate(dateText)) {
    return {
      ok: false,
      reason: `The order date "${shorten(row.ordered_at)}" must be a real date like 2025-03-01, or left empty for today.`,
    };
  }

  return {
    ok: true,
    value: {
      customerEmail: email,
      productName,
      quantity,
      orderedAt: dateText.length === 0 ? today : dateText,
    },
  };
}

// --------------------------------- SQL ------------------------------------
//
// Fixed queries used by the import tools and queue consumers. Every query
// filters `org_id = $1` so row-level security is backed by an explicit tenant
// filter; test/query-check.test.ts fails if one loses it.

export const insertImport = `insert into imports (org_id, import_id, created_by, status, total_rows)
values ($1, $2, $3, 'queued', $4)
returning import_id, status, total_rows, created_at`;

export const markImportQueueFailed = `update imports
set status = 'failed',
    status_reason = $3,
    updated_at = now(),
    finished_at = now()
where org_id = $1 and import_id = $2`;

export const selectImportForUpdate = `select import_id,
       created_by,
       status,
       total_rows,
       rows_done,
       rows_failed,
       status_reason,
       created_at,
       updated_at,
       finished_at
from imports
where org_id = $1 and import_id = $2
for update`;

export const selectImportStatus = `select import_id,
       status,
       total_rows,
       rows_done,
       rows_failed,
       status_reason,
       created_at,
       updated_at,
       finished_at
from imports
where org_id = $1 and import_id = $2 and created_by = $3`;

// The dashboard's "pending imports" block: the signed-in user's newest import,
// so it can show progress without the user pasting an import_id. Scoped to the
// company and the user who started it.
export const selectLatestImportId = `select import_id
from imports
where org_id = $1 and created_by = $2
order by created_at desc
limit 1`;

export const selectFailedImportRows = `select row_number, reason
from import_rows
where org_id = $1 and import_id = $2 and status = 'failed'
order by row_number
limit 11`;

export const countFailedImportReasons = `select reason, count(*)::int as count
from import_rows
where org_id = $1 and import_id = $2 and status = 'failed'
group by reason
order by count desc, reason
limit 5`;

export const findImportRow = `select status, order_id
from import_rows
where org_id = $1 and import_id = $2 and row_number = $3`;

export const insertImportRowDone = `insert into import_rows (org_id, import_id, row_number, status, order_id)
values ($1, $2, $3, 'done', $4)
on conflict (org_id, import_id, row_number) do nothing`;

export const insertImportRowFailed = `insert into import_rows (org_id, import_id, row_number, status, reason)
values ($1, $2, $3, 'failed', $4)
on conflict (org_id, import_id, row_number) do nothing`;

export const refuseImport = `update imports
set status = 'refused',
    status_reason = $3,
    updated_at = now(),
    finished_at = now()
where org_id = $1
  and import_id = $2
  and created_by = $4
  and status in ('queued', 'processing')`;

export const refreshImportProgress = `update imports i
set rows_done = counts.done,
    rows_failed = counts.failed,
    status = case
      when i.status in ('refused', 'failed') then i.status
      when counts.done + counts.failed >= i.total_rows then 'completed'
      else 'processing'
    end,
    updated_at = now(),
    finished_at = case
      when i.status in ('refused', 'failed') then i.finished_at
      when counts.done + counts.failed >= i.total_rows
        then coalesce(i.finished_at, now())
      else i.finished_at
    end
from (
  select
    count(*) filter (where status = 'done')::int as done,
    count(*) filter (where status = 'failed')::int as failed
  from import_rows
  where org_id = $1 and import_id = $2
) counts
where i.org_id = $1 and i.import_id = $2`;

export const insertImportedOrder = `insert into orders (org_id, order_id, customer_id, ordered_at, import_id, import_row)
values ($1, $2, $3, $4, $5, $6)
on conflict (org_id, import_id, import_row) do nothing
returning order_id`;

export const findImportedOrder = `select order_id
from orders
where org_id = $1 and import_id = $2 and import_row = $3`;

// Every fixed query in this module, for the query check.
export const IMPORT_QUERIES: string[] = [
  insertImport,
  markImportQueueFailed,
  selectImportForUpdate,
  selectImportStatus,
  selectFailedImportRows,
  countFailedImportReasons,
  findImportRow,
  insertImportRowDone,
  insertImportRowFailed,
  refuseImport,
  refreshImportProgress,
  insertImportedOrder,
  findImportedOrder,
  selectLatestImportId,
];

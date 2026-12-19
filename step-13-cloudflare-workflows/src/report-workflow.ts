import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  REPORT_APPROVAL_EVENT,
  REPORT_APPROVAL_TIMEOUT,
  REPORT_STEP_RETRIES,
  reportApprovalSchema,
  salesReportParamsSchema,
  type ReportApproval,
  type ReportOutcome,
  type ReportPartial,
  type SalesReportParams,
} from "./reports";
import {
  closeReportRefused,
  computeReportTotals,
  publishReportRun,
  readReportPageForWorkflow,
  saveReportReady,
} from "./report-service";

// One year-end sales report, as a durable Cloudflare Workflow:
//
//   1. read the year's orders from Neon in pages (one durable step per page)
//   2. merge the page totals by month, product and customer
//   3. save the report and mark it awaiting approval
//   4. wait for an admin's approval event (step.waitForEvent, up to 7 days)
//   5. re-check the approver's and starter's rights, then publish or refuse
//
// Every step's result is saved. If the Worker crashes or is redeployed, the
// run resumes from the first unfinished step: finished pages are not read
// again, and the saved totals are not recomputed or overwritten.

const STEP_CONFIG = {
  retries: REPORT_STEP_RETRIES,
  timeout: "1 minute",
} as const;

export async function runSalesReport(
  payload: unknown,
  step: WorkflowStep,
): Promise<ReportOutcome> {
  const parsed = salesReportParamsSchema.safeParse(payload);
  if (!parsed.success) {
    throw new NonRetryableError(
      "The sales report workflow received invalid parameters.",
      "invalid_params",
    );
  }
  const params = parsed.data;

  const partials: ReportPartial[] = [];
  let cursor = "";
  let page = 1;

  for (;;) {
    const result = await step.do(
      `read orders page ${page}`,
      STEP_CONFIG,
      async () => readReportPageForWorkflow(params, page, cursor),
    );
    partials.push(result.partial);
    if (result.next_cursor === null) break;
    cursor = result.next_cursor;
    page += 1;
  }

  const summary = await step.do(
    "compute report totals",
    STEP_CONFIG,
    async () => computeReportTotals(params, partials),
  );

  const saved = await step.do(
    "save report for approval",
    STEP_CONFIG,
    async () => saveReportReady(params, summary),
  );
  if (!saved.saved) return saved.outcome;

  let approval: ReportApproval | null = null;
  try {
    const event = await step.waitForEvent<ReportApproval>(
      "wait for approval",
      {
        type: REPORT_APPROVAL_EVENT,
        timeout: REPORT_APPROVAL_TIMEOUT,
      },
    );
    const parsedApproval = reportApprovalSchema.safeParse(event.payload);
    if (parsedApproval.success) approval = parsedApproval.data;
  } catch {
    // step.waitForEvent throws when its timeout passes without an event.
    approval = null;
  }

  const approved = approval;
  if (approved === null) {
    return await step.do(
      "close report as refused",
      STEP_CONFIG,
      async () =>
        closeReportRefused(
          params,
          `No approval arrived within ${REPORT_APPROVAL_TIMEOUT}, so the report was not published. Start a new report to try again.`,
        ),
    );
  }

  return await step.do("publish report", STEP_CONFIG, async () =>
    publishReportRun(params, approved),
  );
}

// The Workflow class must be exported from the Worker's main module, or
// Wrangler cannot bind it (SALES_REPORT_WORKFLOW in wrangler.jsonc).
export class SalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportParams
> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportParams>>,
    step: WorkflowStep,
  ): Promise<ReportOutcome> {
    return runSalesReport(event.payload, step);
  }
}

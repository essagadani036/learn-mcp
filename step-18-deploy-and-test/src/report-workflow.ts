import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  REPORT_APPROVAL_EVENT,
  REPORT_APPROVAL_TIMEOUT,
  REPORT_CONFIRM_EVENT,
  REPORT_CONFIRM_ORDER_COUNT,
  REPORT_CONFIRM_TIMEOUT,
  REPORT_STEP_RETRIES,
  REPORT_WORKFLOW_NAME,
  reportApprovalSchema,
  reportConfirmationSchema,
  salesReportParamsSchema,
  type ReportApproval,
  type ReportConfirmation,
  type ReportOutcome,
  type ReportPartial,
  type SalesReportParams,
} from "./reports";
import { withSpan } from "./observability";
import {
  applyReportConfirmation,
  askReportConfirmation,
  closeReportRefused,
  computeReportTotals,
  countOrdersForReport,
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

  // One span for the whole run, with the year and Workflow name only. Each
  // durable step is traced by the Workflows runtime under it, so a slow page
  // read or a failed publish is visible in one trace.
  return withSpan(
    "workflow.sales_report",
    {
      "workflow.name": REPORT_WORKFLOW_NAME,
      "workflow.year": params.year,
    },
    () => runReportSteps(params, step),
  );
}

async function runReportSteps(
  params: SalesReportParams,
  step: WorkflowStep,
): Promise<ReportOutcome> {
  // Step 14: a big report asks for the user's confirmation first. The task
  // (MCP Tasks) shows the elicitation while this run waits on the event, and
  // tasks/update sends the answer. The wait is durable and costs nothing.
  const orderCount = await step.do(
    "check report size",
    STEP_CONFIG,
    async () => {
      const count = await countOrdersForReport(params);
      if (count > REPORT_CONFIRM_ORDER_COUNT) {
        await askReportConfirmation(params, count);
        return count;
      }
      return 0;
    },
  );

  if (orderCount > 0) {
    let confirmation: ReportConfirmation | null = null;
    try {
      const event = await step.waitForEvent<ReportConfirmation>(
        "wait for confirmation",
        {
          type: REPORT_CONFIRM_EVENT,
          timeout: REPORT_CONFIRM_TIMEOUT,
        },
      );
      const parsedConfirmation = reportConfirmationSchema.safeParse(
        event.payload,
      );
      if (parsedConfirmation.success) confirmation = parsedConfirmation.data;
    } catch {
      // No answer before the timeout: the report is closed below.
      confirmation = null;
    }

    const decision = await step.do(
      "apply the confirmation",
      STEP_CONFIG,
      async () => applyReportConfirmation(params, confirmation),
    );
    if (!decision.proceed) return decision.outcome;
  }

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

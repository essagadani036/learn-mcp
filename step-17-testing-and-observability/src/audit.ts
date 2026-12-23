import type { Tenant } from "./tenant";

// One structured line per tool call, written to the Worker's logs (Workers
// Logs keeps them for its retention window; ship them to a log service for
// longer). It answers "who called what, when, and how did it end" without
// recording the arguments: those may hold customer emails, CSV rows or policy
// text, and the token must never be logged at all.
export type AuditErrorType =
  | "rate_limited"
  | "unauthorized"
  | "invalid_input"
  | "unknown_tool"
  | "protocol_error"
  | "input_required"
  | "tool_error"
  | "server_error";

export type AuditEntry = {
  type: "audit.tool_call";
  at: string;
  orgId: string;
  userId: string;
  tool: string;
  method: string;
  status: number;
  outcome: "ok" | "error";
  /**
   * A coarse category for a failed call, so errors can be counted and
   * searched without storing the message, which may quote customer data.
   * Absent when the call succeeded.
   */
  errorType?: AuditErrorType;
  durationMs: number;
};

export function auditToolCall(entry: AuditEntry): void {
  console.log(JSON.stringify(entry));
}

export type AuditResult = {
  outcome: "ok" | "error";
  errorType?: AuditErrorType;
};

/**
 * The outcome of one MCP exchange, from the response the client gets.
 *
 * The body is read from a clone and only its shape is kept (an error code, an
 * isError flag): the message is never copied into the log.
 */
export async function auditResult(response: Response): Promise<AuditResult> {
  const fromStatus: AuditErrorType | undefined =
    response.status === 429
      ? "rate_limited"
      : response.status === 401 || response.status === 403
        ? "unauthorized"
        : response.status === 404
          ? "unknown_tool"
          : response.status === 400
            ? "invalid_input"
            : response.status >= 500
              ? "server_error"
              : undefined;

  let fromBody: AuditErrorType | undefined;
  if (response.headers.get("content-type")?.includes("application/json")) {
    try {
      const body = (await response.clone().json()) as {
        error?: { code?: number };
        result?: { isError?: boolean; resultType?: string };
      };
      if (body.error !== undefined) {
        fromBody =
          body.error.code === -32602 ? "invalid_input" : "protocol_error";
      } else if (body.result?.resultType === "input_required") {
        // A confirmation or task input is not a failure: the call is waiting
        // for the user, and the retry finishes it.
        fromBody = "input_required";
      } else if (body.result?.isError === true) {
        fromBody = "tool_error";
      }
    } catch {
      // A streamed or empty body: the status is the result we can prove.
    }
  }

  const errorType = fromStatus ?? fromBody;
  return { outcome: errorType === undefined ? "ok" : "error", errorType };
}

export function auditTenantFields(tenant: Tenant): {
  orgId: string;
  userId: string;
} {
  return { orgId: tenant.orgId, userId: tenant.userId };
}

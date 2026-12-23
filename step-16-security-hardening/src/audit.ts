import type { Tenant } from "./tenant";

// One structured line per tool call, written to the Worker's logs (Workers
// Logs keeps them for its retention window; ship them to a log service for
// longer). It answers "who called what, when, and how did it end" without
// recording the arguments: those may hold customer emails, CSV rows or policy
// text, and the token must never be logged at all.
export type AuditEntry = {
  type: "audit.tool_call";
  at: string;
  orgId: string;
  userId: string;
  tool: string;
  method: string;
  status: number;
  outcome: "ok" | "error";
  durationMs: number;
};

export function auditToolCall(entry: AuditEntry): void {
  console.log(JSON.stringify(entry));
}

/** The outcome of one MCP exchange, from the response the client gets. */
export async function auditOutcome(
  response: Response,
): Promise<"ok" | "error"> {
  if (!response.ok) return "error";
  if (!response.headers.get("content-type")?.includes("application/json")) {
    return "ok";
  }

  try {
    const body = (await response.clone().json()) as {
      error?: unknown;
      result?: { isError?: boolean };
    };
    if (body.error !== undefined) return "error";
    if (body.result?.isError === true) return "error";
  } catch {
    // A streamed or empty body: the status is the result we can prove.
  }
  return "ok";
}

export function auditTenantFields(tenant: Tenant): {
  orgId: string;
  userId: string;
} {
  return { orgId: tenant.orgId, userId: tenant.userId };
}

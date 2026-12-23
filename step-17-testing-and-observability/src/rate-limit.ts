import type { Tenant } from "./tenant";
import { userStateFor } from "./user-state";

// At most 20 write-tool calls per user per minute. The count lives in the
// user's Durable Object, so it is exact even when calls arrive at the same
// moment; Workers KV, which can be briefly stale, cannot promise that.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

// A broader limit on every tool call, so a flood of read tools (or repeated
// confirmation attempts) is bounded too. It has its own counter in the same
// object: a burst of reads never spends the write budget.
export const REQUEST_LIMIT = 120;
export const REQUEST_WINDOW_MS = 60_000;

export type LimitCheck =
  | { ok: true; remaining: number }
  | { ok: false; message: string; retryAfterMs: number };

async function takeLimit(
  tenant: Tenant,
  kind: "write" | "request",
  limit: number,
  windowMs: number,
): Promise<LimitCheck> {
  try {
    const stub = userStateFor(tenant);
    const result =
      kind === "write"
        ? await stub.takeWriteToken(limit, windowMs)
        : await stub.takeRequestToken(limit, windowMs);

    if (result.allowed) {
      return { ok: true, remaining: result.remaining };
    }

    const retryAfterMs = Math.max(0, result.resetAt - Date.now());
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    const at = new Date(result.resetAt).toISOString().slice(11, 19);
    const what = kind === "write" ? "write calls" : "tool calls";

    return {
      ok: false,
      retryAfterMs,
      message: `Rate limit reached: at most ${limit} ${what} per user per minute. Try again in ${seconds} second(s), after ${at} UTC. Retrying sooner will fail again.`,
    };
  } catch (error) {
    // Fail closed: if the limit cannot be checked, do not do the work.
    return {
      ok: false,
      retryAfterMs: 1_000,
      message: `Could not check the ${kind} rate limit, so nothing was done: ${
        error instanceof Error ? error.message : "unknown error"
      }. Try again.`,
    };
  }
}

/**
 * Checks and spends one write token before a write tool does any work.
 * When the limit is reached, the message tells the model what happened, when
 * to try again, and that retrying sooner will fail again.
 */
export function checkWriteLimit(tenant: Tenant): Promise<LimitCheck> {
  return takeLimit(tenant, "write", WRITE_LIMIT, WRITE_WINDOW_MS);
}

/** Checks and spends one token from the per-user request limit. */
export function checkRequestLimit(tenant: Tenant): Promise<LimitCheck> {
  return takeLimit(tenant, "request", REQUEST_LIMIT, REQUEST_WINDOW_MS);
}

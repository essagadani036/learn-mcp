import type { Tenant } from "./tenant";
import { userStateFor } from "./user-state";

// At most 20 write-tool calls per user per minute. The count lives in the
// user's Durable Object, so it is exact even when calls arrive at the same
// moment; Workers KV, which can be briefly stale, cannot promise that.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

export type WriteLimitCheck =
  | { ok: true; remaining: number }
  | { ok: false; message: string };

/**
 * Checks and spends one write token before a write tool does any work.
 * When the limit is reached, the message tells the model what happened, when
 * to try again, and that retrying sooner will fail again.
 */
export async function checkWriteLimit(
  tenant: Tenant,
): Promise<WriteLimitCheck> {
  try {
    const result = await userStateFor(tenant).takeWriteToken(
      WRITE_LIMIT,
      WRITE_WINDOW_MS,
    );

    if (result.allowed) {
      return { ok: true, remaining: result.remaining };
    }

    const retryAfterMs = Math.max(0, result.resetAt - Date.now());
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    const at = new Date(result.resetAt).toISOString().slice(11, 19);

    return {
      ok: false,
      message: `Rate limit reached: at most ${WRITE_LIMIT} write calls per user per minute. Try again in ${seconds} second(s), after ${at} UTC. Retrying sooner will fail again; read tools still work.`,
    };
  } catch (error) {
    // Fail closed: if the limit cannot be checked, do not write.
    return {
      ok: false,
      message: `Could not check the write rate limit, so nothing was written: ${
        error instanceof Error ? error.message : "unknown error"
      }. Try again.`,
    };
  }
}

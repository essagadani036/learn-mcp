import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type Tenant } from "./tenant";

// Per-user state that must be exact: a draft order built over several tool
// calls, and the counter behind the write-tool rate limit. One Durable Object
// serves one user of one company, so every call for that user reaches the same
// object and its storage is strongly consistent.
//
// The object name comes only from the verified token (via the tenant), never
// from tool input: org:<orgId>:user:<userId>.

export const DRAFT_KEY = "draft";
export const RATE_LIMIT_KEY = "write-rate-limit";
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_DRAFT_LINES = 20;
const MAX_ITEM_QUANTITY = 100;

export type DraftItem = {
  product_name: string;
  quantity: number;
};

export type Draft = {
  draft_id: string;
  customer_email: string | null;
  ordered_at: string | null;
  items: DraftItem[];
  updated_at: number;
};

export type AddToDraftInput = {
  customer_email?: string;
  ordered_at?: string;
  items: DraftItem[];
};

export type AddToDraftResult =
  | { ok: true; draft: Draft }
  | { ok: false; error: string };

export type WriteTokenResult = {
  allowed: boolean;
  remaining: number;
  resetAt: number;
};

type RateLimitState = {
  windowStart: number;
  count: number;
};

/**
 * The signed-in user's Durable Object. The name is built from the verified
 * company and user IDs, so two companies never share an object even if a user
 * ID matches, and tool arguments can never choose whose state is read.
 */
export function userStateFor(
  tenant: Pick<Tenant, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const name = tenantObjectName(tenant);
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}

export class UserState extends DurableObject<Env> {
  // Shape the whole read-modify-write as one storage closure: no other call
  // for this user can interleave between the read and the write.
  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    return this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const existing = await txn.get<Draft>(DRAFT_KEY);
      const email = input.customer_email?.trim().toLowerCase();

      if (
        email !== undefined &&
        existing?.customer_email != null &&
        existing.customer_email !== email
      ) {
        return {
          ok: false,
          error: `This draft is for customer ${existing.customer_email}. Clear it with clear_draft before starting a draft for ${email}.`,
        };
      }

      if (
        input.ordered_at !== undefined &&
        existing?.ordered_at != null &&
        existing.ordered_at !== input.ordered_at
      ) {
        return {
          ok: false,
          error: `This draft is for order date ${existing.ordered_at}. Clear it with clear_draft before changing the date.`,
        };
      }

      const items: DraftItem[] = existing
        ? existing.items.map((item) => ({ ...item }))
        : [];

      for (const incoming of input.items) {
        const productName = incoming.product_name.trim();
        if (
          productName.length === 0 ||
          productName.length > 100 ||
          !Number.isInteger(incoming.quantity) ||
          incoming.quantity < 1 ||
          incoming.quantity > MAX_ITEM_QUANTITY
        ) {
          return {
            ok: false,
            error: `Each item needs a product name and a whole quantity from 1 to ${MAX_ITEM_QUANTITY}.`,
          };
        }

        const key = productName.toLowerCase();
        const merged = items.find(
          (item) => item.product_name.toLowerCase() === key,
        );
        if (merged) {
          merged.quantity += incoming.quantity;
          if (merged.quantity > MAX_ITEM_QUANTITY) {
            return {
              ok: false,
              error: `A draft can hold at most ${MAX_ITEM_QUANTITY} units of ${merged.product_name}. Submit this draft first, or reduce the quantity.`,
            };
          }
        } else {
          items.push({ product_name: productName, quantity: incoming.quantity });
        }
      }

      if (items.length > MAX_DRAFT_LINES) {
        return {
          ok: false,
          error: `A draft can hold at most ${MAX_DRAFT_LINES} different products. Submit this draft first, or clear it and start a smaller one.`,
        };
      }

      const draft: Draft = {
        draft_id: existing?.draft_id ?? crypto.randomUUID(),
        customer_email: email ?? existing?.customer_email ?? null,
        ordered_at: input.ordered_at ?? existing?.ordered_at ?? null,
        items,
        updated_at: now,
      };

      await txn.put(DRAFT_KEY, draft);
      // Every change pushes the 24-hour clean-up alarm out to 24 hours from
      // now; an untouched draft is cleared by alarm().
      await txn.setAlarm(now + DRAFT_TTL_MS);

      return { ok: true, draft };
    });
  }

  async viewDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
  }

  // Clear only if the expected draft is still the current one, so a submit
  // that raced with a newer draft never throws the new draft away.
  async clearDraft(expectedDraftId?: string): Promise<boolean> {
    return this.ctx.storage.transaction(async (txn) => {
      const draft = await txn.get<Draft>(DRAFT_KEY);
      if (!draft) {
        await txn.deleteAlarm();
        return false;
      }
      if (expectedDraftId !== undefined && draft.draft_id !== expectedDraftId) {
        return false;
      }

      await txn.delete(DRAFT_KEY);
      await txn.deleteAlarm();
      return true;
    });
  }

  /**
   * Takes one token from the per-user write limit. One object handles all of
   * this user's calls in turn, so two simultaneous write tools can never both
   * read the same count and slip past the limit.
   */
  async takeWriteToken(limit: number, windowMs: number): Promise<WriteTokenResult> {
    return this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const stored = await txn.get<RateLimitState>(RATE_LIMIT_KEY);

      const current =
        stored === undefined || now - stored.windowStart >= windowMs
          ? { windowStart: now, count: 0 }
          : stored;

      if (limit <= 0 || current.count >= limit) {
        return {
          allowed: false,
          remaining: 0,
          resetAt: current.windowStart + windowMs,
        };
      }

      const next: RateLimitState = {
        windowStart: current.windowStart,
        count: current.count + 1,
      };
      await txn.put(RATE_LIMIT_KEY, next);

      return {
        allowed: true,
        remaining: limit - next.count,
        resetAt: next.windowStart + windowMs,
      };
    });
  }

  // Alarms run even when no requests arrive (the object wakes for it), which
  // is how stale drafts are cleaned up without a cron job or a tool call.
  async alarm(): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.transaction(async (txn) => {
      const draft = await txn.get<Draft>(DRAFT_KEY);
      if (!draft) {
        await txn.deleteAlarm();
        return;
      }

      const expiresAt = draft.updated_at + DRAFT_TTL_MS;
      if (now >= expiresAt) {
        await txn.delete(DRAFT_KEY);
        await txn.deleteAlarm();
        return;
      }

      // The draft was touched after this alarm was set; wait for its new
      // expiry instead of clearing a draft that is still in use.
      await txn.setAlarm(expiresAt);
    });
  }
}

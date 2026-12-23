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
export const REQUEST_LIMIT_KEY = "request-rate-limit";
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// Step 15: the user's event state, all in this strongly consistent object.
//   EVENT_SUBSCRIPTIONS_KEY  event names this user subscribed to (mirrored
//                            from the Events extension's subscribe/unsubscribe)
//   EVENT_INBOX_KEY          the last delivered events, newest first, for
//                            list_recent_events and for confirming delivery
//   THRESHOLD_SENT_KEY       month -> the threshold event already delivered, so
//                            one crossed threshold alerts each user once
export const EVENT_SUBSCRIPTIONS_KEY = "event-subscriptions";
export const EVENT_INBOX_KEY = "event-inbox";
export const THRESHOLD_SENT_KEY = "threshold-sent";
export const EVENT_INBOX_LIMIT = 50;
const THRESHOLD_MONTHS_KEPT = 24;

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

/** One event as the user's object keeps it. Payload values are JSON scalars so the object's RPC can return them. */
export type EventPayload = Record<string, string | number | boolean | null>;

export type StoredEvent = {
  event_id: string;
  event_name: string;
  payload: EventPayload;
  occurred_at: string;
};

export type DeliverEventResult = "stored" | "duplicate" | "not-subscribed";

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
    return this.#takeToken(RATE_LIMIT_KEY, limit, windowMs);
  }

  /**
   * The broader per-user request limit, checked for every tool call before it
   * runs. It has its own counter, so a burst of reads cannot use up the write
   * budget (or the other way round).
   */
  async takeRequestToken(limit: number, windowMs: number): Promise<WriteTokenResult> {
    return this.#takeToken(REQUEST_LIMIT_KEY, limit, windowMs);
  }

  async #takeToken(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<WriteTokenResult> {
    return this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const stored = await txn.get<RateLimitState>(key);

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
      await txn.put(key, next);

      return {
        allowed: true,
        remaining: limit - next.count,
        resetAt: next.windowStart + windowMs,
      };
    });
  }

  // ---------------------------- event state (step 15) ----------------------

  /**
   * Records that this user subscribed to (or unsubscribed from) an event name.
   * Called from the Events extension's subscribe and unsubscribe callbacks, so
   * the company's queue fan-out knows who wants what. Returns the new list.
   */
  async setEventSubscription(
    eventName: string,
    subscribed: boolean,
  ): Promise<string[]> {
    return this.ctx.storage.transaction(async (txn) => {
      const current =
        (await txn.get<string[]>(EVENT_SUBSCRIPTIONS_KEY)) ?? [];
      const next = subscribed
        ? [...new Set([...current, eventName])].sort()
        : current.filter((name) => name !== eventName);
      await txn.put(EVENT_SUBSCRIPTIONS_KEY, next);
      return next;
    });
  }

  async eventSubscriptions(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>(EVENT_SUBSCRIPTIONS_KEY)) ?? [];
  }

  /**
   * Stores one delivered event for this user, if they subscribed to it and it
   * is not already in the inbox. The event ID is stable, so a queue retry that
   * delivers the same event twice stores it once.
   */
  async deliverEvent(event: StoredEvent): Promise<DeliverEventResult> {
    return this.ctx.storage.transaction(async (txn) => {
      const subscriptions =
        (await txn.get<string[]>(EVENT_SUBSCRIPTIONS_KEY)) ?? [];
      if (!subscriptions.includes(event.event_name)) return "not-subscribed";

      const inbox = (await txn.get<StoredEvent[]>(EVENT_INBOX_KEY)) ?? [];
      if (inbox.some((stored) => stored.event_id === event.event_id)) {
        return "duplicate";
      }

      await txn.put(
        EVENT_INBOX_KEY,
        [event, ...inbox].slice(0, EVENT_INBOX_LIMIT),
      );
      return "stored";
    });
  }

  async recentEvents(limit = 10): Promise<StoredEvent[]> {
    const inbox = (await this.ctx.storage.get<StoredEvent[]>(EVENT_INBOX_KEY)) ?? [];
    return inbox.slice(0, Math.max(1, Math.min(limit, EVENT_INBOX_LIMIT)));
  }

  /**
   * Marks a month's threshold event as delivered to this user. Returns false
   * when it was already marked, so the same crossed threshold is delivered
   * once per user and month, however often a client replays it.
   */
  async markThresholdSent(month: string, eventId: string): Promise<boolean> {
    return this.ctx.storage.transaction(async (txn) => {
      const sent = (await txn.get<Record<string, string>>(THRESHOLD_SENT_KEY)) ?? {};
      if (sent[month] !== undefined) return false;

      sent[month] = eventId;
      // Keep only the newest months; an old month can never fire again.
      const kept = Object.entries(sent)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, THRESHOLD_MONTHS_KEPT);
      await txn.put(THRESHOLD_SENT_KEY, Object.fromEntries(kept));
      return true;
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

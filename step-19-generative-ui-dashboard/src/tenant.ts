import { env } from "cloudflare:workers";

// Who is calling, resolved once per request from the verified access token and
// the auth database. Tools never take a company or user ID as input: the model
// controls tool arguments, so anything it sends could be wrong or hostile.
export type Role = "member" | "admin";

// Which isolation model the company's data uses:
//   shared     the shared Neon database, with row-level security
//   dedicated  the company's own Neon database (enterprise tier)
export type Tier = "shared" | "dedicated";

export type Tenant = {
  userId: string;
  orgId: string;
  role: Role;
  tier: Tier;
};

// A namespaced claim, so it cannot collide with claims another issuer defines.
export const ORG_CLAIM = "https://learn-mcp.panaversity.org/org";

type MembershipRow = {
  organizationId: string;
  role: string;
};

// Organization roles are free-form strings in Better Auth, so anything other
// than "admin" or "owner" is treated as the least privileged role.
function toRole(value: string): Role {
  return value === "admin" || value === "owner" ? "admin" : "member";
}

export async function listMemberships(
  userId: string,
): Promise<MembershipRow[]> {
  const { results } = await env.AUTH_DB.prepare(
    'SELECT "organizationId" AS organizationId, role FROM member WHERE "userId" = ?1 ORDER BY "createdAt" ASC',
  )
    .bind(userId)
    .all<MembershipRow>();

  return results ?? [];
}

/**
 * Everyone who can act in one company. Background event delivery uses it to
 * reach each member's Durable Object; the registry is the auth database, so it
 * is always the current list, not one captured when the event was written.
 */
export async function listCompanyMemberIds(orgId: string): Promise<string[]> {
  const { results } = await env.AUTH_DB.prepare(
    'SELECT "userId" AS userId FROM member WHERE "organizationId" = ?1 ORDER BY "createdAt" ASC',
  )
    .bind(orgId)
    .all<{ userId: string }>();

  return (results ?? []).map((row) => row.userId);
}

/**
 * Reads a company's isolation tier without checking membership. Background
 * work starts from a stored envelope, so it needs the tier before it can query
 * the company's database (and to find the import even if the user was
 * removed).
 */
export async function tenantTier(orgId: string): Promise<Tier> {
  const row = await env.AUTH_DB.prepare(
    "SELECT tier FROM tenants WHERE org_id = ?1",
  )
    .bind(orgId)
    .first<{ tier: string }>();

  return row?.tier === "dedicated" ? "dedicated" : "shared";
}

export type CurrentMembership = {
  role: Role;
  /** The role exactly as stored in the auth database, for finer policies. */
  rawRole: string;
};

/**
 * Re-reads a user's membership in one company for background work, where the
 * request that verified the token is long gone. Returns null when the user is
 * no longer a member. Callers apply their own role policy from `rawRole`.
 */
export async function currentMembership(
  orgId: string,
  userId: string,
): Promise<CurrentMembership | null> {
  const row = await env.AUTH_DB.prepare(
    'SELECT role FROM member WHERE "organizationId" = ?1 AND "userId" = ?2',
  )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!row) return null;
  return { role: toRole(row.role), rawRole: row.role };
}

/**
 * Resolves the caller's company, role and isolation tier.
 *
 * The user ID comes only from the verified token (`sub`). The company is the
 * one the token names when the user is still a member of it, otherwise the
 * user's first company. Membership and role are re-read from the database on
 * every request, so a removal or a demotion takes effect on the next call.
 *
 * Returns null when the token names no known user, or a user with no company.
 */
export async function resolveTenant(
  claims: Record<string, unknown>,
): Promise<Tenant | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  if (userId === null) return null;

  const memberships = await listMemberships(userId);
  if (memberships.length === 0) return null;

  const claimedOrg = claims[ORG_CLAIM];
  const chosen =
    (typeof claimedOrg === "string"
      ? memberships.find((row) => row.organizationId === claimedOrg)
      : undefined) ?? memberships[0];

  return {
    userId,
    orgId: chosen.organizationId,
    role: toRole(chosen.role),
    tier: await tenantTier(chosen.organizationId),
  };
}

/**
 * A KV key (or log field) that belongs to one company: `org:<orgId>:<parts>`.
 * Two companies can never share an entry.
 */
export function tenantKey(
  tenant: Pick<Tenant, "orgId">,
  ...parts: string[]
): string {
  return [`org:${tenant.orgId}`, ...parts].join(":");
}

/**
 * A Durable Object name for one user of one company:
 * `org:<orgId>:user:<userId>[:<parts>]`. Leave the user out with
 * `tenantKey(tenant, "object", ...)` for company-wide state.
 */
export function tenantObjectName(
  tenant: Pick<Tenant, "orgId" | "userId">,
  ...parts: string[]
): string {
  return tenantKey(tenant, "user", tenant.userId, ...parts);
}

/**
 * The tenant envelope carried by every background message: a queue message, a
 * Workflow parameter, a task or an event. The consumer re-checks it before
 * touching data, because rights can change while the work waits.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export function tenantEnvelope(
  tenant: Pick<Tenant, "orgId" | "userId">,
  requestId: string,
): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId };
}

/** Validates an envelope that arrived from outside (a queue, a stored run). */
export function parseTenantEnvelope(value: unknown): TenantEnvelope | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.orgId !== "string" ||
    record.orgId.length === 0 ||
    typeof record.userId !== "string" ||
    record.userId.length === 0 ||
    typeof record.requestId !== "string" ||
    record.requestId.length === 0
  ) {
    return null;
  }
  return {
    orgId: record.orgId,
    userId: record.userId,
    requestId: record.requestId,
  };
}

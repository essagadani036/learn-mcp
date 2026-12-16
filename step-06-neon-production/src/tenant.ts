import { env } from "cloudflare:workers";

// Who is calling, resolved once per request from the verified access token and
// the auth database. Tools never take a company or user ID as input: the model
// controls tool arguments, so anything it sends could be wrong or hostile.
export type Role = "member" | "admin";

export type Tenant = {
  userId: string;
  orgId: string;
  role: Role;
};

// A namespaced claim, so it cannot collide with claims another issuer defines.
export const ORG_CLAIM = "https://learn-mcp.panaversity.org/org";

type MembershipRow = {
  organizationId: string;
  role: string;
};

// Organization roles are free-form strings in Better Auth, so anything other
// than "admin" is treated as the least privileged role.
function toRole(value: string): Role {
  return value === "admin" || value === "owner" ? "admin" : "member";
}

export async function listMemberships(userId: string): Promise<MembershipRow[]> {
  const { results } = await env.AUTH_DB.prepare(
    'SELECT "organizationId" AS organizationId, role FROM member WHERE "userId" = ?1 ORDER BY "createdAt" ASC',
  )
    .bind(userId)
    .all<MembershipRow>();

  return results ?? [];
}

/**
 * Resolves the caller's company and role.
 *
 * The user ID comes only from the verified token (`sub`). The company is the
 * one the token names when the user is still a member of it, otherwise the
 * user's first company. The role is read fresh from the membership table on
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
  };
}

/**
 * The KV key prefix for one user's notes inside one company.
 *
 * Every key starts with the company and the owner, so a note ID from another
 * user is unreachable: the prefix comes from the verified identity, not from
 * the ID the caller sent.
 */
export function notePrefix(tenant: Tenant): string {
  return `org:${tenant.orgId}:user:${tenant.userId}:note:`;
}

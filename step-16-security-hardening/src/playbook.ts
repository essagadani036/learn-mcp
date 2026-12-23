// The per-company sales playbook: targets, product terms and sign-off steps
// that a company admin writes and the company-playbook skill renders.
//
// The values are data. They live in company_settings under forced row-level
// security, are read for the caller's company only, and are quoted inside a
// fixed template (src/skills.ts) so a value can never turn into instructions.

import { forTenant } from "./db";
import type { Tenant } from "./tenant";

export type CompanyPlaybook = {
  sales_target: string;
  product_terms: string;
  sign_off_steps: string;
  updated_at: string | null;
};

// The same limits the migration's check constraints and the tool's input
// schema enforce. Kept here so the skill and the tool agree.
export const PLAYBOOK_LIMITS = {
  sales_target: 300,
  product_terms: 2000,
  sign_off_steps: 2000,
} as const;

export const EMPTY_PLAYBOOK: CompanyPlaybook = {
  sales_target: "",
  product_terms: "",
  sign_off_steps: "",
  updated_at: null,
};

type PlaybookRow = {
  sales_target: string;
  product_terms: string;
  sign_off_steps: string;
  updated_at: Date | string | null;
};

export function shapePlaybook(row: PlaybookRow): CompanyPlaybook {
  return {
    sales_target: String(row.sales_target ?? ""),
    product_terms: String(row.product_terms ?? ""),
    sign_off_steps: String(row.sign_off_steps ?? ""),
    updated_at:
      row.updated_at === null ? null : new Date(row.updated_at).toISOString(),
  };
}

export const selectPlaybook = `select sales_target, product_terms, sign_off_steps, updated_at
from company_settings
where org_id = $1`;

export const upsertPlaybook = `insert into company_settings (org_id, sales_target, product_terms, sign_off_steps, updated_at)
values ($1, $2, $3, $4, now())
on conflict (org_id) do update set
  sales_target = excluded.sales_target,
  product_terms = excluded.product_terms,
  sign_off_steps = excluded.sign_off_steps,
  updated_at = now()
returning sales_target, product_terms, sign_off_steps, updated_at`;

/**
 * Reads the playbook for the caller's company through the tenant router, so
 * row-level security scopes it even if the query forgot its WHERE clause.
 */
export async function readCompanyPlaybook(
  tenant: Tenant,
): Promise<CompanyPlaybook> {
  const row = await forTenant(tenant, async (client) => {
    const result = await client.query(selectPlaybook, [tenant.orgId]);
    return result.rows[0] as PlaybookRow | undefined;
  });
  return row ? shapePlaybook(row) : EMPTY_PLAYBOOK;
}

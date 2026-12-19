import { z } from "zod";
import { forTenant } from "./db";
import type { Tenant } from "./tenant";

// Registering a customer is a tenant-scoped write: the company comes from the
// verified token and row-level security applies in the transaction. Tools
// never take an org_id, and repeat calls with the same email return the
// existing customer instead of creating a duplicate.

export const registerCustomerInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Enter the customer's name.")
      .max(120, "Keep the customer's name to 120 characters or fewer.")
      .describe("The customer's business name, for example Karachi Foods."),
    email: z
      .string()
      .trim()
      .email("Use the customer's email address, for example ali@karachi-foods.example.")
      .max(200, "Keep the email to 200 characters or fewer.")
      .describe("The customer's email address. It is stored lowercase."),
    city: z
      .string()
      .trim()
      .min(1, "Enter the customer's city.")
      .max(120, "Keep the city to 120 characters or fewer.")
      .describe("The customer's city, for example Karachi."),
  })
  .strict();

export type RegisterCustomerInput = z.infer<typeof registerCustomerInput>;

export type CustomerResult = {
  customer_id: string;
  name: string;
  email: string;
  city: string;
  created: boolean;
};

type CustomerRow = {
  customer_id: string | number;
  name: string;
  email: string;
  city: string;
};

export const findCustomerByEmailFull = `select customer_id, name, email, city
from customers
where org_id = $1 and lower(email) = lower($2)`;

// The unique (org_id, email) constraint makes concurrent calls for the same
// email safe: one inserts and the other inserts nothing, then reads the row.
export const insertCustomer = `insert into customers (org_id, name, email, city)
values ($1, $2, $3, $4)
on conflict (org_id, email) do nothing
returning customer_id, name, email, city`;

function toCustomerResult(row: CustomerRow, created: boolean): CustomerResult {
  return {
    customer_id: String(row.customer_id),
    name: row.name,
    email: row.email,
    city: row.city,
    created,
  };
}

/**
 * Finds a customer in the caller's company by email (case-insensitive) or
 * registers them with the given name and city. Existing customers are
 * returned unchanged with `created: false`, so a retry is safe.
 */
export async function registerCustomerForTenant(
  tenant: Tenant,
  input: RegisterCustomerInput,
): Promise<CustomerResult> {
  const email = input.email.toLowerCase();

  return forTenant(tenant, async (client) => {
    const existing = await client.query<CustomerRow>(findCustomerByEmailFull, [
      tenant.orgId,
      email,
    ]);
    if (existing.rows[0]) return toCustomerResult(existing.rows[0], false);

    const inserted = await client.query<CustomerRow>(insertCustomer, [
      tenant.orgId,
      input.name,
      email,
      input.city,
    ]);
    if (inserted.rows[0]) return toCustomerResult(inserted.rows[0], true);

    const raced = await client.query<CustomerRow>(findCustomerByEmailFull, [
      tenant.orgId,
      email,
    ]);
    if (!raced.rows[0]) {
      throw new Error("The customer could not be saved or found.");
    }
    return toCustomerResult(raced.rows[0], false);
  });
}

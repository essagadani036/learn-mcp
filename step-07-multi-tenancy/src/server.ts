import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import {
  ANOMALY_QUERIES,
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_NAMES,
  DESIGN_COMPARISONS,
  DESIGN_COMPARISON_NAMES,
  describeSchema,
  type Row,
} from "./sales";
import {
  buildListOrdersQuery,
  buildSummaryQuery,
  createOrderInput,
  findCustomerByEmail,
  findProductByName,
  insertOrder,
  insertOrderItem,
  listOrdersInput,
  nextOrderId,
  readOrder,
  summaryInput,
  encodeOrderCursor,
} from "./orders";
import { baseUrl } from "./auth";
import type { Auth } from "./auth";
import {
  listMemberships,
  tenantKey,
  type Tenant,
} from "./tenant";

// Everything a tool may use besides the tenant context. `auth` is the Better
// Auth instance, wired in by the Worker so the member tools can write through
// its database adapter.
export type ServerDeps = { auth?: Auth };

// Tool failures are results, not exceptions: `isError` tells the model the
// call failed, and the text says what to do next.
function toolError(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
  };
}

const rowSchema = z.record(z.string(), z.unknown());

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Builds a fresh MCP server for one request.
 *
 * The tenant is resolved from the verified token before this runs, and every
 * query below binds its organization as a parameter.
 */
export function createServer(
  tenant: Tenant,
  deps: ServerDeps = {},
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-07",
    version: "1.0.0",
  });

  registerSalesTools(server, tenant);
  registerProductionTools(server, tenant);
  registerCompanyTools(server, tenant, deps);

  return server;
}

function registerSalesTools(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Describe the sales database: its tables, their columns and types, and their primary, unique and foreign keys. Use this when the user asks how the data is organized, what a table holds, or why the design is normalized. Returns the public schema only; staging holds the original messy spreadsheet.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
              }),
            ),
            keys: z.array(
              z.object({
                name: z.string(),
                type: z.enum(["primary", "unique", "foreign"]),
                columns: z.array(z.string()),
                references: z.string().optional(),
              }),
            ),
          }),
        ),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const tables = await forTenant(tenant, (client) => describeSchema(client));
        const text = tables
          .map((table) => {
            const keys = table.keys
              .map(
                (key) =>
                  `${key.type}(${key.columns.join(", ")})${
                    key.references ? ` -> ${key.references}` : ""
                  }`,
              )
              .join("; ");
            return `${table.table}: ${table.columns
              .map((column) => `${column.name} ${column.type}`)
              .join(", ")}${keys ? ` | ${keys}` : ""}`;
          })
          .join("\n");

        return {
          content: [{ type: "text", text: text || "The database is empty." }],
          structuredContent: { tables },
        };
      } catch (error) {
        return toolError(
          `Could not read the schema: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try describe_schema again.`,
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of the named sales questions for the signed-in user's company. Pick the question that matches what the user asked, for example monthly_revenue for revenue over time, top_products for best sellers, best_customers for the biggest buyers. The query is fixed and reviewed; you cannot send your own SQL.",
      inputSchema: z
        .object({
          question: z
            .enum(BUSINESS_QUESTION_NAMES)
            .describe(
              BUSINESS_QUESTION_NAMES.map(
                (name) => `${name}: ${BUSINESS_QUESTIONS[name].description}`,
              ).join(" | "),
            ),
        })
        .strict(),
      outputSchema: z.object({
        question: z.string(),
        rows: z.array(rowSchema),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ question }) => {
      const { sql } = BUSINESS_QUESTIONS[question];

      try {
        const rows = await forTenant(tenant, async (client) => {
          const result = await client.query(sql, [tenant.orgId]);
          return result.rows as Row[];
        });

        const text =
          rows.length === 0
            ? "No rows. This company has no sales data yet: run `npm run db:seed -- <org-id>`."
            : rows
                .map((row) =>
                  Object.entries(row)
                    .map(([key, value]) => `${key}: ${String(value)}`)
                    .join(" | "),
                )
                .join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: { question, rows },
        };
      } catch (error) {
        return toolError(
          `Could not run the ${question} question: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try again, or ask the user to check the database connection.`,
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Run one question against both the original flat spreadsheet (staging.flat_sales) and the normalized tables, and report where they disagree, plus the anomalies the flat design allows: one customer with several cities, one product with several prices, and cells holding several products. Use this when the user asks why normalization matters or what goes wrong with a spreadsheet.",
      inputSchema: z
        .object({
          metric: z
            .enum(DESIGN_COMPARISON_NAMES)
            .describe(
              DESIGN_COMPARISON_NAMES.map(
                (name) => `${name}: ${DESIGN_COMPARISONS[name].description}`,
              ).join(" | "),
            ),
        })
        .strict(),
      outputSchema: z.object({
        metric: z.string(),
        flat: z.array(rowSchema),
        normalized: z.array(rowSchema),
        differences: z.array(
          z.object({
            key: z.string(),
            flat: z.number().nullable(),
            normalized: z.number().nullable(),
          }),
        ),
        anomalies: z.object({
          customerCityConflicts: z.array(rowSchema),
          productPriceConflicts: z.array(rowSchema),
          multiValuedCells: z.number(),
        }),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ metric }) => {
      const { flat, normalized } = DESIGN_COMPARISONS[metric];

      try {
        const result = await forTenant(tenant, async (client) => {
          const flatRows = (await client.query(flat, [tenant.orgId]))
            .rows as Row[];
          const normalizedRows = (await client.query(normalized, [
            tenant.orgId,
          ])).rows as Row[];
          const customerCityConflicts = (
            await client.query(ANOMALY_QUERIES.customer_city_conflicts, [
              tenant.orgId,
            ])
          ).rows as Row[];
          const productPriceConflicts = (
            await client.query(ANOMALY_QUERIES.product_price_conflicts, [
              tenant.orgId,
            ])
          ).rows as Row[];
          const multiValuedCells = Number(
            (
              await client.query(ANOMALY_QUERIES.multi_valued_cells, [
                tenant.orgId,
              ])
            ).rows[0]?.rows ?? 0,
          );

          return {
            flatRows,
            normalizedRows,
            customerCityConflicts,
            productPriceConflicts,
            multiValuedCells,
          };
        });

        const differences = compareSeries(result.flatRows, result.normalizedRows);

        const lines = [
          `The flat table and the normalized tables disagree on ${differences.length} value(s).`,
          ...differences.map(
            (difference) =>
              `- ${difference.key}: flat ${difference.flat ?? "missing"}, normalized ${difference.normalized ?? "missing"}`,
          ),
          `Customers with more than one city in the flat table: ${result.customerCityConflicts.length}.`,
          `Products with more than one price in the flat table: ${result.productPriceConflicts.length}.`,
          `Rows with several products in one cell: ${result.multiValuedCells}.`,
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            metric,
            flat: result.flatRows,
            normalized: result.normalizedRows,
            differences,
            anomalies: {
              customerCityConflicts: result.customerCityConflicts,
              productPriceConflicts: result.productPriceConflicts,
              multiValuedCells: result.multiValuedCells,
            },
          },
        };
      } catch (error) {
        return toolError(
          `Could not compare designs: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try again.`,
        );
      }
    },
  );
}

/**
 * Lines two result sets up by their first column and compares their last
 * (numeric) column.
 */
function compareSeries(
  flatRows: Row[],
  normalizedRows: Row[],
): Array<{ key: string; flat: number | null; normalized: number | null }> {
  const toSeries = (rows: Row[]): Map<string, number> => {
    const series = new Map<string, number>();
    for (const row of rows) {
      const values = Object.values(row);
      series.set(String(values[0]), Number(values[values.length - 1]));
    }
    return series;
  };

  const flatSeries = toSeries(flatRows);
  const normalizedSeries = toSeries(normalizedRows);
  const keys = new Set([...flatSeries.keys(), ...normalizedSeries.keys()]);

  return [...keys]
    .sort()
    .map((key) => ({
      key,
      flat: flatSeries.get(key) ?? null,
      normalized: normalizedSeries.get(key) ?? null,
    }))
    .filter((difference) => difference.flat !== difference.normalized);
}

function registerProductionTools(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's orders, newest first, one row per order with its total. Filter by date range, customer or product, and page with the cursor. Use it when the user asks to see or search orders; use get_sales_summary for totals.",
      inputSchema: listOrdersInput,
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_id: z.string(),
            ordered_at: z.string(),
            customer: z.string(),
            city: z.string(),
            items: z.number(),
            total: z.string(),
          }),
        ),
        nextCursor: z.string().nullable(),
        summary: z.string(),
      }),
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      let query;
      try {
        query = buildListOrdersQuery(tenant.orgId, input);
      } catch (error) {
        return toolError(
          `${error instanceof Error ? error.message : "That cursor is invalid."} Call list_orders again without a cursor.`,
        );
      }

      try {
        const rows = await forTenant(tenant, async (client) => {
          const result = await client.query(query.text, query.values);
          return result.rows as Row[];
        });

        const page = rows.slice(0, input.limit);
        const last = page[page.length - 1];
        const nextCursor =
          rows.length > input.limit && last
            ? encodeOrderCursor({
                orderedAt: toDateString(last.ordered_at),
                orderId: String(last.order_id),
              })
            : null;

        const orders = page.map((row) => ({
          order_id: String(row.order_id),
          ordered_at: toDateString(row.ordered_at),
          customer: String(row.customer),
          city: String(row.city),
          items: Number(row.items),
          total: String(row.total),
        }));

        const total = orders
          .reduce((sum, order) => sum + Number(order.total), 0)
          .toFixed(2);

        const summary =
          orders.length === 0
            ? "No orders match."
            : `${orders.length} order(s), ${total} in total on this page.${
                nextCursor === null
                  ? " That is the last page."
                  : " More pages exist: pass nextCursor to continue."
              }`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { orders, nextCursor, summary },
        };
      } catch (error) {
        return toolError(
          `Could not list orders: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try again, or narrow the filters.`,
        );
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Totals for your company grouped by month, product or customer, optionally for a date range. Use it when the user asks for revenue over time, best products or best customers. It returns at most 20 groups.",
      inputSchema: summaryInput,
      outputSchema: z.object({
        group_by: z.string(),
        from: z.string(),
        to: z.string(),
        rows: z.array(rowSchema),
        totalRevenue: z.string(),
      }),
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      const query = buildSummaryQuery(tenant.orgId, input);

      try {
        const rows = await forTenant(tenant, async (client) => {
          const result = await client.query(query.text, query.values);
          return result.rows as Row[];
        });

        const totalRevenue = rows
          .reduce((sum, row) => sum + Number(row.revenue ?? 0), 0)
          .toFixed(2);

        const lines = rows.map((row) =>
          Object.entries(row)
            .map(([key, value]) => `${key}: ${toScalar(value)}`)
            .join(" | "),
        );

        const text =
          rows.length === 0
            ? "No sales in that range."
            : `${rows.length} group(s), ${totalRevenue} in total.\n${lines.join("\n")}`;

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            group_by: input.group_by,
            from: input.from,
            to: input.to,
            rows,
            totalRevenue,
          },
        };
      } catch (error) {
        return toolError(
          `Could not summarize sales: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try again.`,
        );
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for an existing customer. It checks every product and quantity first, then saves the order and its lines in one transaction, copying the current product price into each line. Use it only when the user explicitly asks to create or record an order.",
      inputSchema: createOrderInput,
      outputSchema: z.object({
        order_id: z.string(),
        ordered_at: z.string(),
        customer: z.string(),
        email: z.string(),
        lines: z.array(
          z.object({
            product: z.string(),
            quantity: z.number(),
            unit_price: z.string(),
            line_total: z.string(),
          }),
        ),
        total: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const orderedAt = input.ordered_at ?? new Date().toISOString().slice(0, 10);

      try {
        return await forTenant(tenant, async (client) => {
          const customer = (
            await client.query(findCustomerByEmail, [
              tenant.orgId,
              input.customer_email,
            ])
          ).rows[0];

          if (!customer) {
            // Throwing rolls the transaction back, so a half-made order is
            // never committed.
            throw new ToolInputError(
              `No customer with the email "${input.customer_email}" in your company. Check the email, or ask the user for the right one.`,
            );
          }

          // Merge repeated product names and check every product first.
          const wanted = new Map<string, number>();
          for (const item of input.items) {
            wanted.set(
              item.product_name.toLowerCase(),
              (wanted.get(item.product_name.toLowerCase()) ?? 0) + item.quantity,
            );
          }

          const products = [];
          for (const [name, quantity] of wanted) {
            const product = (
              await client.query(findProductByName, [tenant.orgId, name])
            ).rows[0];
            if (!product) {
              throw new ToolInputError(
                `No product named "${name}" in your company. Use the exact name from describe_schema or list_orders.`,
              );
            }
            products.push({ product, quantity });
          }

          const orderId = (
            await client.query<{ order_id: string }>(nextOrderId, [tenant.orgId])
          ).rows[0]?.order_id;
          if (!orderId) throw new Error("Could not allocate an order ID.");

          await client.query(insertOrder, [
            tenant.orgId,
            orderId,
            customer.customer_id,
            orderedAt,
          ]);

          for (const { product, quantity } of products) {
            await client.query(insertOrderItem, [
              tenant.orgId,
              orderId,
              product.product_id,
              quantity,
              product.list_price,
            ]);
          }

          const lines = (
            await client.query(readOrder, [tenant.orgId, orderId])
          ).rows as Row[];

          const shaped = lines.map((row) => ({
            product: String(row.product),
            quantity: Number(row.quantity),
            unit_price: String(row.unit_price),
            line_total: String(row.line_total),
          }));

          const total = shaped
            .reduce((sum, line) => sum + Number(line.line_total), 0)
            .toFixed(2);

          const text = `Created order ${orderId} for ${customer.name} on ${orderedAt}: ${shaped
            .map((line) => `${line.quantity} x ${line.product}`)
            .join(", ")} (total ${total}).`;

          return {
            content: [{ type: "text", text }],
            structuredContent: {
              order_id: orderId,
              ordered_at: orderedAt,
              customer: String(customer.name),
              email: input.customer_email,
              lines: shaped,
              total,
            },
          };
        });
      } catch (error) {
        if (error instanceof ToolInputError) {
          return toolError(error.message);
        }
        return toolError(
          `Could not create the order: ${
            error instanceof Error ? error.message : "unknown error"
          }. Nothing was saved; fix the input and try again.`,
        );
      }
    },
  );
}

/** A validation failure whose message is safe to show the model. */
class ToolInputError extends Error {}

/** pg returns `date` columns as Date objects; tools return YYYY-MM-DD. */
function toDateString(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

function toScalar(value: unknown): string {
  if (value instanceof Date) return toDateString(value);
  if (value === null || value === undefined) return "null";
  return String(value);
}

function registerCompanyTools(
  server: McpServer,
  tenant: Tenant,
  deps: ServerDeps,
): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the caller's company with their roles. Only a company admin may use it; a member gets a clear permission error.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        members: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          }),
        ),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      // Hiding a tool from a member's tool list is not a permission: the role
      // is checked here, on every call.
      if (tenant.role !== "admin") {
        return toolError(
          "You need the admin role in this company to list its members (403 Forbidden). Ask a company admin for access.",
        );
      }

      let members: Array<{
        id: string;
        name: string;
        email: string;
        role: string;
      }>;

      try {
        const { results } = await env.AUTH_DB.prepare(
          'SELECT u.id AS id, u.name AS name, u.email AS email, m.role AS role FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ?1 ORDER BY u.name ASC',
        )
          .bind(tenant.orgId)
          .all<{
            id: string;
            name: string;
            email: string;
            role: string;
          }>();
        members = results ?? [];
      } catch {
        return toolError(
          "Could not load the company's members. Call list_company_members again to retry.",
        );
      }

      const text =
        members.length === 0
          ? "No members found."
          : members
              .map((member) => `- ${member.name} (${member.role}) — ${member.email}`)
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { members },
      };
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role and which one this connection is using. Use it when the user asks which companies they can access. No tool can switch the company: the user reconnects the app and picks another one.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            role: z.string(),
            active: z.boolean(),
          }),
        ),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      const { results } = await env.AUTH_DB.prepare(
        'SELECT m."organizationId" AS orgId, o.name AS name, m.role AS role, (m."organizationId" = ?2) AS active FROM member m JOIN organization o ON o.id = m."organizationId" WHERE m."userId" = ?1 ORDER BY m."createdAt" ASC',
      )
        .bind(tenant.userId, tenant.orgId)
        .all<{
          orgId: string;
          name: string;
          role: string;
          active: number;
        }>();

      const companies = (results ?? []).map((row) => ({
        orgId: row.orgId,
        name: row.name,
        role: row.role,
        active: row.active === 1,
      }));

      const active = companies.find((company) => company.active);
      const text = `${companies
        .map(
          (company) =>
            `- ${company.name} (${company.role})${company.active ? " <- this connection" : ""}`,
        )
        .join("\n")}\n\nThis connection speaks for ${
        active?.name ?? tenant.orgId
      } only. To work in another company, disconnect and reconnect the app and pick it there; no tool can switch it.`;

      return {
        content: [{ type: "text", text }],
        structuredContent: { companies },
      };
    },
  );

  const settingsSchema = z.object({
    currency: z.string(),
    fiscal_year_start_month: z.number(),
    sales_threshold: z.string(),
    updated_at: z.string().nullable(),
  });

  const selectSettings = `select currency, fiscal_year_start_month, sales_threshold, updated_at
from company_settings
where org_id = $1`;

  const upsertSettings = `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
values ($1, $2, $3, $4, now())
on conflict (org_id) do update set
  currency = excluded.currency,
  fiscal_year_start_month = excluded.fiscal_year_start_month,
  sales_threshold = excluded.sales_threshold,
  updated_at = now()`;

  type SettingsRow = {
    currency: string;
    fiscal_year_start_month: number;
    sales_threshold: string;
    updated_at: Date | string | null;
  };

  function shapeSettings(row: SettingsRow) {
    return {
      currency: row.currency,
      fiscal_year_start_month: Number(row.fiscal_year_start_month),
      sales_threshold: String(row.sales_threshold),
      updated_at:
        row.updated_at === null ? null : new Date(row.updated_at).toISOString(),
    };
  }

  const defaultSettings: SettingsRow = {
    currency: "PKR",
    fiscal_year_start_month: 1,
    sales_threshold: "0",
    updated_at: null,
  };

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in company's settings: currency, fiscal year start month and sales threshold. Cached per company in Workers KV. Use it before a report that depends on the currency or the fiscal year.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ settings: settingsSchema }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      const cacheKey = tenantKey(tenant, "settings");

      try {
        const cached = await env.CACHE.get(cacheKey, "json");
        if (cached !== null) {
          return {
            content: [
              { type: "text", text: `Company settings (cached): ${JSON.stringify(cached)}` },
            ],
            structuredContent: { settings: settingsSchema.parse(cached) },
          };
        }

        const row = await forTenant(tenant, async (client) => {
          const result = await client.query(selectSettings, [tenant.orgId]);
          return (result.rows[0] as SettingsRow | undefined) ?? defaultSettings;
        });

        const settings = shapeSettings(row);
        await env.CACHE.put(cacheKey, JSON.stringify(settings), {
          expirationTtl: 3600,
        });

        return {
          content: [
            { type: "text", text: `Company settings: ${JSON.stringify(settings)}` },
          ],
          structuredContent: { settings },
        };
      } catch (error) {
        return toolError(
          `Could not read the company settings: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try again.`,
        );
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the company's currency (three-letter code), fiscal year start month (1-12) or sales threshold. Admin only. The cached copy in Workers KV is cleared. Use it only when an admin explicitly asks to change a setting.",
      inputSchema: z
        .object({
          currency: z
            .string()
            .regex(/^[A-Z]{3}$/, "Use a three-letter code such as PKR or USD.")
            .optional(),
          fiscal_year_start_month: z
            .number()
            .int()
            .min(1)
            .max(12)
            .optional()
            .describe("The month the fiscal year starts, 1-12."),
          sales_threshold: z
            .number()
            .min(0, "The threshold cannot be negative.")
            .optional()
            .describe("The sales amount that needs extra approval."),
        })
        .strict()
        .refine(
          (value) => Object.values(value).some((field) => field !== undefined),
          "Send at least one setting to change.",
        ),
      outputSchema: z.object({ settings: settingsSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      if (tenant.role !== "admin") {
        return toolError(
          "You need the admin role in this company to change its settings (403 Forbidden). Ask a company admin.",
        );
      }

      try {
        const settings = await forTenant(tenant, async (client) => {
          const current = await client.query(selectSettings, [tenant.orgId]);
          const row = (current.rows[0] as SettingsRow | undefined) ?? defaultSettings;

          const merged = {
            currency: input.currency ?? row.currency,
            fiscal_year_start_month:
              input.fiscal_year_start_month ?? Number(row.fiscal_year_start_month),
            sales_threshold: String(input.sales_threshold ?? row.sales_threshold),
          };

          const updated = await client.query(
            `${upsertSettings}
returning currency, fiscal_year_start_month, sales_threshold, updated_at`,
            [
              tenant.orgId,
              merged.currency,
              merged.fiscal_year_start_month,
              merged.sales_threshold,
            ],
          );
          return updated.rows[0] as SettingsRow;
        });

        // The cached copy is now wrong, so it is cleared, not patched.
        await env.CACHE.delete(tenantKey(tenant, "settings"));

        const shaped = shapeSettings(settings);
        return {
          content: [
            { type: "text", text: `Updated company settings: ${JSON.stringify(shaped)}` },
          ],
          structuredContent: { settings: shaped },
        };
      } catch (error) {
        return toolError(
          `Could not update the company settings: ${
            error instanceof Error ? error.message : "unknown error"
          }. Nothing was changed.`,
        );
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone by email to join the company, with the member or admin role. Admin only. The server sends no email: it returns an accept link you can share. The invitee accepts it on the server's page after signing in with that email.",
      inputSchema: z
        .object({
          email: z.string().trim().email().max(200),
          role: z.enum(["member", "admin"]).default("member"),
        })
        .strict(),
      outputSchema: z.object({
        invitationId: z.string(),
        email: z.string(),
        role: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      if (tenant.role !== "admin") {
        return toolError(
          "You need the admin role in this company to invite members (403 Forbidden). Ask a company admin.",
        );
      }

      if (!deps.auth) {
        return toolError("Invitations are not available in this server setup.");
      }

      const normalized = email.toLowerCase();

      const existingMember = await env.AUTH_DB.prepare(
        'SELECT m.id FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ?1 AND lower(u.email) = ?2',
      )
        .bind(tenant.orgId, normalized)
        .first();

      if (existingMember) {
        return toolError(
          `${email} is already a member of this company. Use list_company_members to see everyone.`,
        );
      }

      const existingInvite = await env.AUTH_DB.prepare(
        "SELECT id FROM invitation WHERE organizationId = ?1 AND lower(email) = ?2 AND status = 'pending'",
      )
        .bind(tenant.orgId, normalized)
        .first();

      if (existingInvite) {
        return toolError(
          `${email} already has a pending invitation. Share the existing link, or wait for it to expire.`,
        );
      }

      try {
        const context = await deps.auth.$context;
        const invitation = await context.adapter.create<{ id: string }>({
          model: "invitation",
          data: {
            organizationId: tenant.orgId,
            email: normalized,
            role,
            status: "pending",
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            inviterId: tenant.userId,
            createdAt: new Date(),
          },
        });

        const acceptUrl = `${baseUrl()}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;

        return {
          content: [
            {
              type: "text",
              text: `Invited ${email} as ${role}. Send them this link: ${acceptUrl}`,
            },
          ],
          structuredContent: {
            invitationId: invitation.id,
            email: normalized,
            role,
            acceptUrl,
          },
        };
      } catch (error) {
        return toolError(
          `Could not create the invitation: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try again.`,
        );
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from the company by email. Admin only. Their next tool call fails because membership is checked on every request. You cannot remove yourself.",
      inputSchema: z
        .object({ email: z.string().trim().email().max(200) })
        .strict(),
      outputSchema: z.object({
        removed: z.boolean(),
        email: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      if (tenant.role !== "admin") {
        return toolError(
          "You need the admin role in this company to remove members (403 Forbidden). Ask a company admin.",
        );
      }

      if (!deps.auth) {
        return toolError("Member removal is not available in this server setup.");
      }

      const target = await env.AUTH_DB.prepare(
        'SELECT m.id AS memberId, m."userId" AS userId FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ?1 AND lower(u.email) = ?2',
      )
        .bind(tenant.orgId, email.toLowerCase())
        .first<{ memberId: string; userId: string }>();

      if (!target) {
        return toolError(
          `No member with the email ${email} in this company. Use list_company_members to see everyone.`,
        );
      }

      if (target.userId === tenant.userId) {
        return toolError(
          "You cannot remove yourself. Ask another company admin.",
        );
      }

      try {
        const context = await deps.auth.$context;
        await context.adapter.delete({
          model: "member",
          where: [{ field: "id", value: target.memberId }],
        });

        return {
          content: [
            {
              type: "text",
              text: `Removed ${email}. They lose access on their next call.`,
            },
          ],
          structuredContent: { removed: true, email },
        };
      } catch (error) {
        return toolError(
          `Could not remove the member: ${
            error instanceof Error ? error.message : "unknown error"
          }. Try again.`,
        );
      }
    },
  );
}

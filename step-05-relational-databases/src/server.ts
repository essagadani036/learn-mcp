import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { withDatabase } from "./db";
import {
  ANOMALY_QUERIES,
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_NAMES,
  DESIGN_COMPARISONS,
  DESIGN_COMPARISON_NAMES,
  describeSchema,
  type Row,
} from "./sales";
import type { Tenant } from "./tenant";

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
export function createServer(tenant: Tenant): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "1.0.0",
  });

  registerSalesTools(server, tenant);
  registerCompanyTools(server, tenant);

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
        const tables = await withDatabase((client) => describeSchema(client));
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
        const rows = await withDatabase(async (client) => {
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
        const result = await withDatabase(async (client) => {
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

function registerCompanyTools(server: McpServer, tenant: Tenant): void {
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
}

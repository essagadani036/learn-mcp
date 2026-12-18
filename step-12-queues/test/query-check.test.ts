import { describe, expect, it } from "vitest";
import {
  buildListOrdersQuery,
  buildSummaryQuery,
  findCustomerByEmail,
  findOrderByDraft,
  findProductByName,
  insertOrder,
  insertOrderItem,
  insertOrderWithDraft,
  listOrdersInput,
  nextOrderId,
  readOrder,
  summaryInput,
} from "../src/orders";
import {
  ANOMALY_QUERIES,
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
} from "../src/sales";
import {
  buildPolicySearchQuery,
  buildProductSearchQuery,
  LIST_PRODUCTS_TO_EMBED,
} from "../src/retrieval";
import {
  IMPORT_QUERIES,
  countFailedImportReasons,
  findImportRow,
  findImportedOrder,
  insertImport,
  insertImportRowDone,
  insertImportRowFailed,
  insertImportedOrder,
  markImportQueueFailed,
  refreshImportProgress,
  refuseImport,
  selectFailedImportRows,
  selectImportForUpdate,
  selectImportStatus,
} from "../src/imports";

// The data matrix proves that row-level security hides another company's
// rows. It cannot prove that a query asks for the right company: a query with
// no org_id filter still returns only the caller's rows, because the policy
// adds the filter. This check reads the queries themselves and fails when a
// business read loses its explicit org_id filter, so a mistake is caught
// before RLS silently rescues it.

const listOrders = buildListOrdersQuery("org-x", {
  ...listOrdersInput.parse({}),
  from: "2025-01-01",
  customer: "karachi",
  product: "rice",
});

const READ_QUERIES: Array<[string, string]> = [
  ...Object.entries(BUSINESS_QUESTIONS).map(
    ([name, question]) =>
      [`business question ${name}`, question.sql] as [string, string],
  ),
  ...Object.entries(DESIGN_COMPARISONS).flatMap(([name, comparison]) => [
    [`${name} (flat)`, comparison.flat] as [string, string],
    [`${name} (normalized)`, comparison.normalized] as [string, string],
  ]),
  ...Object.entries(ANOMALY_QUERIES).map(
    ([name, sql]) => [`anomaly ${name}`, sql] as [string, string],
  ),
  ["list_orders", listOrders.text],
  ...(["month", "product", "customer"] as const).map(
    (groupBy) =>
      [
        `summary ${groupBy}`,
        buildSummaryQuery("org-x", summaryInput.parse({ group_by: groupBy }))
          .text,
      ] as [string, string],
  ),
  ["findCustomerByEmail", findCustomerByEmail],
  ["findOrderByDraft", findOrderByDraft],
  ["findProductByName", findProductByName],
  ["nextOrderId", nextOrderId],
  ["readOrder", readOrder],
  ["search_sales_policy", buildPolicySearchQuery("org-x", [1], 0.5).text],
  ["find_products", buildProductSearchQuery("org-x", [1], 0.5).text],
  ["LIST_PRODUCTS_TO_EMBED", LIST_PRODUCTS_TO_EMBED],
  ["selectImportForUpdate", selectImportForUpdate],
  ["selectImportStatus", selectImportStatus],
  ["selectFailedImportRows", selectFailedImportRows],
  ["countFailedImportReasons", countFailedImportReasons],
  ["findImportRow", findImportRow],
  ["findImportedOrder", findImportedOrder],
  ["refreshImportProgress", refreshImportProgress],
  ["markImportQueueFailed", markImportQueueFailed],
  ["refuseImport", refuseImport],
];

describe("query check", () => {
  it.each(READ_QUERIES)("%s filters by org_id = $1", (_name, sql) => {
    expect(sql).toMatch(/org_id\s*=\s*\$1/);
  });

  it("writes always name org_id as a column", () => {
    for (const sql of [
      insertOrder,
      insertOrderWithDraft,
      insertOrderItem,
      insertImport,
      insertImportRowDone,
      insertImportRowFailed,
      insertImportedOrder,
    ]) {
      expect(sql).toMatch(/insert into \w+ \(org_id,/);
    }
  });

  it("keeps every import query in the checked list", () => {
    expect(new Set(IMPORT_QUERIES).size).toBe(IMPORT_QUERIES.length);
    expect(IMPORT_QUERIES).toHaveLength(13);
  });
});

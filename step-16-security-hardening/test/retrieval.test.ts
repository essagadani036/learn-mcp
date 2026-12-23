import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import demoDiscounts from "../policies/demo-company/discounts.md?raw";
import demoReturns from "../policies/demo-company/returns.md?raw";
import demoCredit from "../policies/demo-company/credit-terms.md?raw";
import matrixDiscounts from "../policies/matrix-company-b/discounts.md?raw";
import matrixReturns from "../policies/matrix-company-b/returns.md?raw";
import matrixCredit from "../policies/matrix-company-b/credit-terms.md?raw";
import retrievalQuestionsRaw from "../evals/retrieval.json?raw";
import { forTenant } from "../src/db";
import { testEmbedding } from "../src/embed";
import {
  EMBEDDING_DIMENSIONS,
  assertEmbeddings,
  cosineSimilarity,
  embedTextForTest,
  testEmbedder,
} from "../src/embedding-core";
import { mcpFetch } from "../src/mcp";
import {
  MAX_DOCUMENT_CHARS,
  parsePolicyDocument,
  thresholdFor,
  vectorLiteral,
} from "../src/retrieval";
import type { Tenant } from "../src/tenant";
import { confirmationTokenInText } from "./confirm";

const POLICY_FILES: Record<string, Record<string, string>> = {
  "demo-company": {
    "discounts.md": demoDiscounts,
    "returns.md": demoReturns,
    "credit-terms.md": demoCredit,
  },
  "matrix-company-b": {
    "discounts.md": matrixDiscounts,
    "returns.md": matrixReturns,
    "credit-terms.md": matrixCredit,
  },
};

type Expected = "abstain" | { document: string; line: number };
type EvalQuestion = { org_id: string; question: string; expected: Expected };
type EvalSet = {
  companies: string[];
  targets: { foundInTopThree: number; correctAbstention: number };
  questions: EvalQuestion[];
};

const evalSet = JSON.parse(retrievalQuestionsRaw) as EvalSet;
const testThreshold = thresholdFor("test");

describe("passages, embeddings and the fixed question set", () => {
  it("splits a policy document into one passage per numbered rule, with lines", () => {
    const parsed = parsePolicyDocument(
      "# Returns\n\n1. Unopened goods may be returned within 14 days.\n2. Opened food cannot be returned.\n",
    );
    expect(parsed.title).toBe("Returns");
    expect(parsed.rules).toEqual([
      { line: 1, content: "Unopened goods may be returned within 14 days." },
      { line: 2, content: "Opened food cannot be returned." },
    ]);
  });

  it("rejects documents that are not numbered rules, are too large or repeat a line", () => {
    expect(() => parsePolicyDocument("No numbered rules here.")).toThrow(
      /numbered line/i,
    );
    expect(() =>
      parsePolicyDocument("1. One rule.\n1. The same number again."),
    ).toThrow(/more than once/i);
    expect(() => parsePolicyDocument("# Empty\n")).toThrow(/no rules/i);
    expect(() =>
      parsePolicyDocument(`1. ${"x".repeat(MAX_DOCUMENT_CHARS)}`),
    ).toThrow(/limit/i);
  });

  it("checks that every embedding has the model's 1,024 dimensions", () => {
    const good = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    expect(assertEmbeddings(["a"], [good])).toEqual([good]);
    expect(() => assertEmbeddings(["a"], [[1, 2, 3]])).toThrow(/1024/);
    expect(() => assertEmbeddings(["a", "b"], [good])).toThrow(/vectors/);
    expect(() =>
      assertEmbeddings(["a"], [new Array<number>(1024).fill(Number.NaN)]),
    ).toThrow(/finite/);
  });

  it("makes deterministic unit vectors with the test embedder", () => {
    const first = embedTextForTest("returned goods for restaurants");
    const second = embedTextForTest("returned goods for restaurants");
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first).toEqual(second);
    const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 6);
    expect(cosineSimilarity(first, first)).toBeCloseTo(1, 6);
  });

  it("keeps twelve questions, six per company: five answerable and one abstention each", () => {
    expect(evalSet.companies).toEqual(["demo-company", "matrix-company-b"]);
    expect(evalSet.questions).toHaveLength(12);

    for (const company of evalSet.companies) {
      const questions = evalSet.questions.filter(
        (question) => question.org_id === company,
      );
      expect(questions).toHaveLength(6);
      expect(
        questions.filter((question) => question.expected === "abstain"),
      ).toHaveLength(1);
      expect(
        questions.filter((question) => question.expected !== "abstain"),
      ).toHaveLength(5);

      for (const question of questions) {
        const expected = question.expected;
        if (expected === "abstain") continue;
        const text = POLICY_FILES[company]?.[expected.document];
        expect(text, `${company} has no ${expected.document}`).toBeDefined();
        const parsed = parsePolicyDocument(text ?? "");
        expect(
          parsed.rules.some((rule) => rule.line === expected.line),
          `${company} ${expected.document} has no line ${expected.line}`,
        ).toBe(true);
      }
    }
  });

  // The CI gate: the same fixed question set, embedded and ranked with the
  // deterministic test embedder and the real question-splitting code, fails
  // when found-in-top-three or correct abstention drops below the targets.
  it("meets the retrieval targets with the deterministic test embedder", async () => {
    const embeddedByCompany = new Map<
      string,
      Array<{
        document: string;
        line: number;
        embedding: number[];
      }>
    >();

    for (const company of evalSet.companies) {
      const files = POLICY_FILES[company] ?? {};
      const rows: Array<{ document: string; line: number; content: string }> =
        [];
      for (const [document, text] of Object.entries(files)) {
        for (const rule of parsePolicyDocument(text).rules) {
          rows.push({ document, line: rule.line, content: rule.content });
        }
      }
      const vectors = await testEmbedder(rows.map((row) => row.content));
      embeddedByCompany.set(
        company,
        rows.map((row, index) => ({
          document: row.document,
          line: row.line,
          embedding: vectors[index]!,
        })),
      );
    }

    let answerable = 0;
    let foundInTopThree = 0;
    let unanswerable = 0;
    let correctAbstention = 0;

    for (const item of evalSet.questions) {
      const [questionEmbedding] = await testEmbedder([item.question]);
      const passages = embeddedByCompany.get(item.org_id) ?? [];
      // Only this company's passages are candidates, as RLS enforces in the
      // database. Below the threshold nothing is returned: abstain.
      const retrieved = passages
        .map((passage) => ({
          document: passage.document,
          line: passage.line,
          similarity: cosineSimilarity(questionEmbedding!, passage.embedding),
        }))
        .filter((passage) => passage.similarity >= testThreshold)
        .sort((left, right) => right.similarity - left.similarity)
        .slice(0, 3);

      const expected = item.expected;
      if (expected === "abstain") {
        unanswerable += 1;
        if (retrieved.length === 0) correctAbstention += 1;
        expect(retrieved, `"${item.question}" should abstain`).toEqual([]);
      } else {
        answerable += 1;
        const found = retrieved.some(
          (passage) =>
            passage.document === expected.document &&
            passage.line === expected.line,
        );
        if (found) foundInTopThree += 1;
        expect(
          found,
          `"${item.question}" expected ${expected.document} line ${expected.line}, got ${JSON.stringify(retrieved)}`,
        ).toBe(true);
      }
    }

    expect(foundInTopThree).toBeGreaterThanOrEqual(
      evalSet.targets.foundInTopThree,
    );
    expect(correctAbstention).toBeGreaterThanOrEqual(
      evalSet.targets.correctAbstention,
    );
    expect(foundInTopThree).toBe(answerable);
    expect(correctAbstention).toBe(unanswerable);
  });
});

// --------------------- the tools against a real database --------------------

const MCP_URL = "http://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

type McpResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: McpResult;
  error?: { code: number; message: string; data?: unknown };
};

async function callTool(
  tenant: Tenant,
  name: string,
  args: Record<string, unknown>,
  id = 1,
  options: { embedding?: ReturnType<typeof testEmbedding> } = {},
): Promise<McpResult> {
  const first = await callToolOnce(tenant, name, args, id, options);
  // A destructive tool asks for confirmation first; answer it as a client
  // without elicitation would, by returning the sealed token.
  const token =
    first.isError === true
      ? confirmationTokenInText(first.content?.[0]?.text)
      : undefined;
  if (token === undefined) return first;
  return callToolOnce(
    tenant,
    name,
    { ...args, confirmation_token: token },
    id,
    options,
  );
}

async function callToolOnce(
  tenant: Tenant,
  name: string,
  args: Record<string, unknown>,
  id = 1,
  options: { embedding?: ReturnType<typeof testEmbedding> } = {},
): Promise<McpResult> {
  const request = new Request(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const response = await mcpFetch(tenant, {
    embedding: options.embedding ?? testEmbedding(),
  })(request, env, ctx);
  expect(response.status).toBe(200);

  const body = await response.text();
  if (response.headers.get("content-type")?.includes("application/json")) {
    const message = JSON.parse(body) as JsonRpcResponse;
    if (!message.result) {
      throw new Error(`No tool result: ${JSON.stringify(message)}`);
    }
    return message.result;
  }

  const messages = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map(
      (line) => JSON.parse(line.slice("data:".length).trim()) as JsonRpcResponse,
    );
  const reply = messages.find((message) => message.id === id);
  if (!reply?.result) {
    throw new Error(`No JSON-RPC result for id ${id} in: ${body}`);
  }
  return reply.result;
}

const hasDatabase = Boolean(env.DATABASE_URL);
// A dedicated-tier call needs both the owner connection (for seeding in the
// tests) and the enterprise Hyperdrive binding (what the server actually uses).
// A deployment that omits the binding skips these tests.
const hasEnterprise = Boolean(
  env.ENTERPRISE_DATABASE_URL &&
    (env as Env & { HYPERDRIVE_ENTERPRISE?: Hyperdrive }).HYPERDRIVE_ENTERPRISE,
);

const testA: Tenant = {
  userId: "retrieval-user-a",
  orgId: "retrieval-org-a",
  role: "admin",
  tier: "shared",
};
const testB: Tenant = {
  userId: "retrieval-user-b",
  orgId: "retrieval-org-b",
  role: "admin",
  tier: "shared",
};
const memberA: Tenant = { ...testA, role: "member" };

const TEST_A_POLICY = `# Discounts
1. Repeat customers ordering 50 units of one product may receive up to 10% off that product.
2. No discount above 15% may be offered without written approval from a company director.
3. Unopened goods may be returned within 14 days of delivery with the original invoice.
`;

const TEST_B_POLICY = `# Discounts
1. Repeat customers ordering 50 units of one product may receive up to 25% off that product.
2. New customers may receive up to 5% off their first order.
`;

type SeedProduct = {
  category: string;
  name: string;
  listPrice: number;
  description: string;
};

// One connection per company: clear any leftovers from an earlier run and, if
// given one, seed a product whose description is embedded with the same test
// embedder the tools use.
async function prepareRetrievalOrg(
  tenant: Tenant,
  product?: SeedProduct,
): Promise<void> {
  const vector = product
    ? vectorLiteral((await testEmbedder([product.description]))[0]!)
    : null;

  await forTenant(tenant, async (client) => {
    await client.query("delete from policy_documents where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from order_items where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from orders where org_id = $1", [tenant.orgId]);
    await client.query("delete from products where org_id = $1", [
      tenant.orgId,
    ]);
    await client.query("delete from categories where org_id = $1", [
      tenant.orgId,
    ]);

    if (!product || vector === null) return;

    const categoryRow = await client.query<{ category_id: string }>(
      "insert into categories (org_id, name) values ($1, $2) returning category_id",
      [tenant.orgId, product.category],
    );
    await client.query(
      `insert into products (org_id, category_id, name, list_price, description, description_embedding)
       values ($1, $2, $3, $4, $5, $6::vector)`,
      [
        tenant.orgId,
        categoryRow.rows[0]!.category_id,
        product.name,
        product.listPrice,
        product.description,
        vector,
      ],
    );
  });
}

describe.skipIf(!hasDatabase)(
  "retrieval tools against a real database",
  () => {
    beforeAll(async () => {
      await prepareRetrievalOrg(testA, {
        category: "Oils",
        name: "Cooking Oil 5L",
        listPrice: 2200,
        description:
          "A five litre bottle of cooking oil for frying and everyday cooking.",
      });
      await prepareRetrievalOrg(testB, {
        category: "Cold storage",
        name: "Vaccine Fridge",
        listPrice: 185000,
        description:
          "A refrigerated cabinet for keeping vaccines cold in clinics.",
      });
    }, 45_000);

    afterAll(async () => {
      await prepareRetrievalOrg(testA);
      await prepareRetrievalOrg(testB);
    }, 45_000);

    it("adds a policy document with one passage per rule", async () => {
      const result = await callTool(testA, "add_policy_document", {
        document_id: "discounts.md",
        document: TEST_A_POLICY,
      });

      expect(result.isError, result.content?.[0]?.text).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        document_id: "discounts.md",
        title: "Discounts",
        rules: 3,
        replaced: false,
        lines: [1, 2, 3],
      });

      const stored = await forTenant(testA, async (client) => {
        const result = await client.query<{ line: number; content: string }>(
          "select line, content from policy_passages where org_id = $1 and document_id = $2 order by line",
          [testA.orgId, "discounts.md"],
        );
        return result.rows;
      });
      expect(stored).toHaveLength(3);
      expect(stored[0]?.content).toContain("10% off");
    });

    it("replaces the previous version of a document, keeping only its new rules", async () => {
      const first = await callTool(testA, "add_policy_document", {
        document_id: "credit-terms.md",
        document: "# Credit terms\n1. Old rule one.\n2. Old rule two.\n",
      });
      expect(first.structuredContent?.replaced).toBe(false);

      const second = await callTool(testA, "add_policy_document", {
        document_id: "credit-terms.md",
        document: "# Credit terms\n1. Established customers may apply for 30-day credit terms after three paid orders.\n",
        },
      );
      expect(second.isError, second.content?.[0]?.text).not.toBe(true);
      expect(second.structuredContent).toMatchObject({
        replaced: true,
        rules: 1,
        lines: [1],
      });

      const stored = await forTenant(testA, async (client) => {
        const result = await client.query<{ line: number; content: string }>(
          "select line, content from policy_passages where org_id = $1 and document_id = $2 order by line",
          [testA.orgId, "credit-terms.md"],
        );
        return result.rows;
      });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.line).toBe(1);
      expect(stored[0]?.content).not.toContain("Old rule");
    });

    it("lets an admin replace a document and refuses a member with a clear 403", async () => {
      const refused = await callTool(memberA, "add_policy_document", {
        document_id: "member.md",
        document: "1. A member must not be able to add this rule.\n",
      });
      expect(refused.isError).toBe(true);
      expect(refused.content?.[0]?.text).toContain("admin role");
      expect(refused.content?.[0]?.text).toContain("403");

      const stored = await forTenant(testA, async (client) => {
        const result = await client.query(
          "select 1 from policy_documents where org_id = $1 and document_id = 'member.md'",
          [testA.orgId],
        );
        return result.rows.length;
      });
      expect(stored).toBe(0);
    });

    it("returns clear errors for invalid and oversized documents", async () => {
      const invalid = await callTool(testA, "add_policy_document", {
        document_id: "broken.md",
        document: "This line is not a numbered rule.\n",
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.content?.[0]?.text).toMatch(/numbered line/i);

      const huge = await callTool(testA, "add_policy_document", {
        document_id: "huge.md",
        document: `1. ${"a".repeat(MAX_DOCUMENT_CHARS)}\n`,
      });
      expect(huge.isError).toBe(true);
      expect(huge.content?.[0]?.text).toContain("limit");
    });

    it("searches policies by meaning and cites document, line and similarity", async () => {
      const result = await callTool(testA, "search_sales_policy", {
        question:
          "How much discount can repeat customers get when ordering 50 units of one product?",
      });
      expect(result.isError, result.content?.[0]?.text).not.toBe(true);

      const structured = result.structuredContent as {
        abstained: boolean;
        threshold: number;
        passages: Array<{
          document: string;
          line: number;
          content: string;
          similarity: number;
        }>;
      };
      expect(structured.abstained).toBe(false);
      expect(structured.passages.length).toBeGreaterThan(0);
      expect(structured.passages.length).toBeLessThanOrEqual(3);
      expect(structured.passages[0]).toMatchObject({
        document: "discounts.md",
        line: 1,
      });
      expect(structured.passages[0]?.content).toContain("10% off");
      expect(structured.passages[0]?.similarity).toBeGreaterThanOrEqual(
        structured.threshold,
      );
      expect(result.content?.[0]?.text).toContain("discounts.md line 1");
    });

    it("abstains below the threshold and says the policies don't cover it", async () => {
      const result = await callTool(testA, "search_sales_policy", {
        question: "Do you install cold storage rooms for restaurants?",
      });
      expect(result.isError).not.toBe(true);

      const structured = result.structuredContent as {
        abstained: boolean;
        passages: unknown[];
        message: string;
      };
      expect(structured.abstained).toBe(true);
      expect(structured.passages).toEqual([]);
      expect(structured.message).toMatch(/policies don't cover/i);
      expect(result.content?.[0]?.text).toMatch(/policies don't cover/i);
    });

    it("never returns another company's passage, even for the same question", async () => {
      await callTool(testB, "add_policy_document", {
        document_id: "discounts.md",
        document: TEST_B_POLICY,
      });

      const question =
        "How much discount can repeat customers get when ordering 50 units of one product?";
      const fromA = await callTool(testA, "search_sales_policy", { question });
      const fromB = await callTool(testB, "search_sales_policy", { question });

      const passagesA = fromA.structuredContent?.passages as Array<{
        content: string;
      }>;
      const passagesB = fromB.structuredContent?.passages as Array<{
        content: string;
      }>;
      expect(passagesA.length).toBeGreaterThan(0);
      expect(passagesB.length).toBeGreaterThan(0);
      expect(passagesA[0]?.content).toContain("10% off");
      expect(passagesA[0]?.content).not.toContain("25% off");
      expect(passagesB[0]?.content).toContain("25% off");
      expect(passagesB[0]?.content).not.toContain("10% off");

      // Even a query that forgets its own filter sees only its company's rows,
      // and a write for another company is refused by WITH CHECK.
      const visibleToA = await forTenant(testA, async (client) => {
        const result = await client.query<{ org_id: string; content: string }>(
          "select org_id, content from policy_passages",
        );
        return result.rows;
      });
      expect(visibleToA.length).toBeGreaterThan(0);
      expect(visibleToA.every((row) => row.org_id === testA.orgId)).toBe(true);
      expect(visibleToA.some((row) => row.content.includes("25% off"))).toBe(
        false,
      );

      const foreignVector = vectorLiteral(
        new Array<number>(EMBEDDING_DIMENSIONS).fill(1 / EMBEDDING_DIMENSIONS),
      );
      await expect(
        forTenant(testA, async (client) => {
          await client.query(
            `insert into policy_passages (org_id, document_id, line, content, embedding)
             values ($1, 'discounts.md', 99, 'Leak', $2::vector)`,
            [testB.orgId, foreignVector],
          );
        }),
      ).rejects.toThrow();
    });

    it("searches product descriptions by meaning inside the company", async () => {
      const fromA = await callTool(testA, "find_products", {
        query: "cooking oil for frying",
      });
      expect(fromA.isError, fromA.content?.[0]?.text).not.toBe(true);

      const productsA = fromA.structuredContent?.products as Array<{
        name: string;
        description: string;
        category: string;
        list_price: string;
        similarity: number;
      }>;
      expect(productsA.length).toBeGreaterThan(0);
      expect(productsA[0]?.name).toBe("Cooking Oil 5L");
      expect(productsA[0]?.category).toBe("Oils");
      expect(productsA[0]?.description).toContain("cooking oil");
      expect(productsA[0]?.list_price).toBe("2200.00");
      expect(productsA.some((product) => product.name === "Vaccine Fridge")).toBe(
        false,
      );

      const fromB = await callTool(testB, "find_products", {
        query: "vaccine fridge cold storage",
      });
      const productsB = fromB.structuredContent?.products as Array<{
        name: string;
      }>;
      expect(productsB[0]?.name).toBe("Vaccine Fridge");
      expect(productsB.some((product) => product.name === "Cooking Oil 5L")).toBe(
        false,
      );
    });

    it("keeps the pgvector schema, forced RLS and HNSW indexes in place", async () => {
      const state = await forTenant(testA, async (client) => {
        const dimensions = await client.query<{
          table_name: string;
          column_name: string;
          type: string;
        }>(`
          select c.relname as table_name, a.attname as column_name,
                 format_type(a.atttypid, a.atttypmod) as type
          from pg_attribute a
          join pg_class c on c.oid = a.attrelid
          where (c.relname = 'policy_passages' and a.attname = 'embedding')
             or (c.relname = 'products' and a.attname = 'description_embedding')
          order by 1, 2
        `);

        const rls = await client.query<{
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(`
          select relname, relrowsecurity, relforcerowsecurity
          from pg_class
          where relname in ('policy_documents', 'policy_passages')
          order by relname
        `);

        const indexes = await client.query<{ indexname: string }>(`
          select indexname from pg_indexes
          where indexname in (
            'policy_passages_embedding_hnsw',
            'products_description_embedding_hnsw'
          )
          order by indexname
        `);

        return {
          dimensions: dimensions.rows,
          rls: rls.rows,
          indexes: indexes.rows.map((row) => row.indexname),
        };
      });

      expect(state.dimensions).toEqual([
        { table_name: "policy_passages", column_name: "embedding", type: "vector(1024)" },
        {
          table_name: "products",
          column_name: "description_embedding",
          type: "vector(1024)",
        },
      ]);
      expect(state.rls).toEqual([
        { relname: "policy_documents", relrowsecurity: true, relforcerowsecurity: true },
        { relname: "policy_passages", relrowsecurity: true, relforcerowsecurity: true },
      ]);
      expect(state.indexes).toEqual([
        "policy_passages_embedding_hnsw",
        "products_description_embedding_hnsw",
      ]);

      // pgvector rejects a vector whose dimensions don't match the column.
      await expect(
        forTenant(testA, async (client) => {
          await client.query(
            `insert into policy_passages (org_id, document_id, line, content, embedding)
             values ($1, 'dimensions.md', 1, 'Wrong size', '[1,2,3]'::vector)`,
            [testA.orgId],
          );
        }),
      ).rejects.toThrow(/1024/);
    });

    it("searches a dedicated-tier company's own database under RLS", async () => {
      if (!hasEnterprise) return;

      const enterpriseOrg = "retrieval-enterprise-org";
      const enterpriseTenant: Tenant = {
        userId: "retrieval-enterprise-user",
        orgId: enterpriseOrg,
        role: "admin",
        tier: "dedicated",
      };
      const enterprisePolicy =
        "Unopened goods may be returned within 45 days with the original invoice.";
      const [embedding] = await testEmbedder([enterprisePolicy]);

      const owner = new Client({
        connectionString: env.ENTERPRISE_DATABASE_URL,
      });
      owner.on("error", (error) =>
        console.error("Enterprise connection error:", error),
      );
      await owner.connect();
      try {
        await owner.query("begin");
        try {
          await owner.query("set local search_path to public");
          await owner.query("select set_config('app.tenant_id', $1, true)", [
            enterpriseOrg,
          ]);
          await owner.query(
            "delete from policy_documents where org_id = $1",
            [enterpriseOrg],
          );
          await owner.query(
            `insert into policy_documents (org_id, document_id, title)
             values ($1, 'returns.md', 'Returns')`,
            [enterpriseOrg],
          );
          await owner.query(
            `insert into policy_passages (org_id, document_id, line, content, embedding)
             values ($1, 'returns.md', 1, $2, $3::vector)`,
            [enterpriseOrg, enterprisePolicy, vectorLiteral(embedding!)],
          );
          await owner.query("commit");
        } catch (error) {
          await owner.query("rollback").catch(() => {});
          throw error;
        }

        const result = await callTool(enterpriseTenant, "search_sales_policy", {
          question: "How long do customers have to return unopened goods?",
        });
        expect(result.isError, result.content?.[0]?.text).not.toBe(true);
        const passages = result.structuredContent?.passages as Array<{
          document: string;
          line: number;
          content: string;
        }>;
        expect(passages[0]).toMatchObject({
          document: "returns.md",
          line: 1,
          content: enterprisePolicy,
        });

        // The same org id on the shared database has no such passage: the
        // tenant router sent the call to the company's own database.
        const sharedResult = await callTool(
          { ...enterpriseTenant, tier: "shared" },
          "search_sales_policy",
          { question: "How long do customers have to return unopened goods?" },
        );
        expect(sharedResult.structuredContent?.abstained).toBe(true);
        expect(sharedResult.structuredContent?.passages).toEqual([]);
      } finally {
        await owner
          .query("begin")
          .then(async () => {
            await owner.query("set local search_path to public");
            await owner.query("select set_config('app.tenant_id', $1, true)", [
              enterpriseOrg,
            ]);
            await owner.query(
              "delete from policy_documents where org_id = $1",
              [enterpriseOrg],
            );
            await owner.query("commit");
          })
          .catch(async () => {
            await owner.query("rollback").catch(() => {});
          });
        await owner.end().catch(() => {});
      }
    });
  },
);

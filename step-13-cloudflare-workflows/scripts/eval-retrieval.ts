// Measures retrieval against the fixed question set in evals/retrieval.json.
//
//   npm run eval:retrieval                    # real model (WORKERS_AI_API_TOKEN)
//   EMBEDDING_MODE=test npm run eval:retrieval # deterministic test embedder
//
// It runs the same tenant-scoped pgvector query the Worker's search tool runs,
// as the owner connection with the company set per transaction, and exits
// non-zero when found-in-top-three or correct abstentions drop below the
// targets in the question set. Load matching embeddings first with
// `npm run embed` in the same mode.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { chooseScriptEmbedding } from "./lib/choose-embedding.ts";
import { buildPolicySearchQuery, RETRIEVAL_LIMIT } from "../src/retrieval.ts";

type Expected = "abstain" | { document: string; line: number };

type EvalQuestion = {
  org_id: string;
  question: string;
  expected: Expected;
};

type EvalSet = {
  description: string;
  companies: string[];
  targets: { foundInTopThree: number; correctAbstention: number };
  questions: EvalQuestion[];
};

function validateEvalSet(value: unknown): EvalSet {
  if (typeof value !== "object" || value === null) {
    throw new Error("evals/retrieval.json must contain a JSON object.");
  }
  const record = value as Record<string, unknown>;
  const questions = record.questions;
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error("evals/retrieval.json needs a non-empty questions array.");
  }
  for (const question of questions) {
    const entry = question as Record<string, unknown>;
    if (typeof entry.org_id !== "string" || typeof entry.question !== "string") {
      throw new Error(
        "Every eval question needs org_id and question strings.",
      );
    }
    const expected = entry.expected;
    const isAbstain = expected === "abstain";
    const isSource =
      typeof expected === "object" &&
      expected !== null &&
      typeof (expected as Record<string, unknown>).document === "string" &&
      typeof (expected as Record<string, unknown>).line === "number";
    if (!isAbstain && !isSource) {
      throw new Error(
        `Question "${entry.question}" needs expected to be "abstain" or { document, line }.`,
      );
    }
  }
  return value as EvalSet;
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error(
    "DATABASE_URL is not set. Put the owner connection string in .dev.vars.",
  );
  process.exit(1);
}

const { mode, embed, threshold } = chooseScriptEmbedding();
const evalSet = validateEvalSet(
  JSON.parse(
    await readFile(join(process.cwd(), "evals", "retrieval.json"), "utf8"),
  ),
);

const client = new Client({ connectionString });
client.on("error", (error) =>
  console.error("Postgres connection error:", error),
);
await client.connect();

let foundInTopThree = 0;
let answerable = 0;
let correctAbstention = 0;
let unanswerable = 0;
let failures = 0;

try {
  for (const item of evalSet.questions) {
    const [queryEmbedding] = await embed([item.question]);
    if (!queryEmbedding) {
      throw new Error("The embedding model returned no vector.");
    }

    const query = buildPolicySearchQuery(
      item.org_id,
      queryEmbedding,
      threshold,
      RETRIEVAL_LIMIT,
    );

    await client.query("begin");
    let rows: Array<Record<string, unknown>>;
    try {
      await client.query("set local search_path to public");
      await client.query("select set_config('app.tenant_id', $1, true)", [
        item.org_id,
      ]);
      rows = (await client.query(query.text, query.values)).rows;
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    }

    const retrieved = rows.map((row) => ({
      document: String(row.document_id),
      line: Number(row.line),
      similarity: Number(row.similarity),
    }));

    let passed: boolean;
    const expected = item.expected;
    if (expected === "abstain") {
      unanswerable += 1;
      passed = retrieved.length === 0;
      if (passed) correctAbstention += 1;
    } else {
      answerable += 1;
      passed = retrieved.some(
        (passage) =>
          passage.document === expected.document &&
          passage.line === expected.line,
      );
      if (passed) foundInTopThree += 1;
    }
    if (!passed) failures += 1;

    const expectedLabel =
      expected === "abstain"
        ? "abstain"
        : `${expected.document} line ${expected.line}`;
    const retrievedLabel =
      retrieved.length === 0
        ? "abstain"
        : retrieved
            .map(
              (passage) =>
                `${passage.document}:${passage.line} (${passage.similarity.toFixed(3)})`,
            )
            .join(", ");

    console.log(
      `${passed ? "PASS" : "FAIL"} ${item.org_id} — "${item.question}"\n     expected ${expectedLabel}; got ${retrievedLabel}`,
    );
  }
} finally {
  await client.end().catch(() => {});
}

const foundPercent =
  answerable === 0 ? 0 : (foundInTopThree / answerable) * 100;
const abstentionPercent =
  unanswerable === 0 ? 0 : (correctAbstention / unanswerable) * 100;

console.log(
  `\nMode: ${mode}, threshold: ${threshold}, questions: ${evalSet.questions.length}`,
);
console.log(
  `Found in top three: ${foundInTopThree}/${answerable} (${foundPercent.toFixed(1)}%), target ${evalSet.targets.foundInTopThree}/${answerable}`,
);
console.log(
  `Correct abstentions: ${correctAbstention}/${unanswerable} (${abstentionPercent.toFixed(1)}%), target ${evalSet.targets.correctAbstention}/${unanswerable}`,
);

const belowTargets =
  foundInTopThree < evalSet.targets.foundInTopThree ||
  correctAbstention < evalSet.targets.correctAbstention;

if (belowTargets) {
  console.error(
    "\nRetrieval dropped below the targets in evals/retrieval.json. If the stored passages were embedded in another mode, run `npm run embed` with matching EMBEDDING_MODE first.",
  );
  process.exit(1);
}

console.log(`\nAll retrieval targets met (${failures} failing question(s)).`);

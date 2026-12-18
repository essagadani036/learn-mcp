// Policy documents, passages and the pgvector queries behind the retrieval
// tools. Pure functions and fixed SQL only: no Worker imports, so the Node
// scripts can import the same splitter, queries and thresholds.

import type { Embedder } from "./embedding-core.ts";

// The question and the passages must be embedded with the same model. These
// two strings label the embedders this step ships (the real model and the
// deterministic test one); each has its own tuned similarity threshold,
// because their scores are on different scales.
export type EmbeddingMode = "workers-ai" | "test";

// Cosine similarity (1 - cosine distance). A passage scoring below the
// threshold is not close enough to be an answer: the tool abstains instead
// of offering the nearest wrong rule. Tuned with scripts/eval-retrieval.ts
// against the fixed question set in evals/retrieval.json.
export const RETRIEVAL_THRESHOLDS: Record<EmbeddingMode, number> = {
  "workers-ai": 0.5,
  test: 0.25,
};

export function thresholdFor(mode: EmbeddingMode, override?: string | number): number {
  if (override !== undefined && override !== "") {
    const value = Number(override);
    if (Number.isFinite(value) && value >= 0 && value <= 1) return value;
    throw new Error(
      `RETRIEVAL_THRESHOLD must be a number between 0 and 1, got "${override}".`,
    );
  }
  return RETRIEVAL_THRESHOLDS[mode];
}

export const RETRIEVAL_LIMIT = 3;
export const PRODUCT_RETRIEVAL_LIMIT = 5;
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES_PER_DOCUMENT = 100;
export const MAX_RULE_CHARS = 1_000;

export type PolicyRule = {
  /** The rule's number in the document, which is also its citation line. */
  line: number;
  content: string;
};

export type RetrievedPassage = {
  document: string;
  line: number;
  content: string;
  similarity: number;
};

export type ProductMatch = {
  product_id: number;
  name: string;
  description: string;
  category: string;
  list_price: string;
  similarity: number;
};

/**
 * Splits a policy document into passages, one per numbered rule.
 *
 * Documents are plain text: a short `# Title` heading, then rules numbered
 * `1.`, `2.`, ... one per line. The rule's number is stored as its line, so
 * "returns.md line 4" points at rule 4.
 */
export function parsePolicyDocument(text: string): {
  title: string | null;
  rules: PolicyRule[];
} {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyDocumentError(
      `The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into separate documents.`,
    );
  }

  let title: string | null = null;
  const rules: PolicyRule[] = [];
  const seenLines = new Set<number>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;

    if (line.startsWith("#")) {
      if (title === null) title = line.replace(/^#+\s*/, "").trim();
      continue;
    }

    const match = /^(\d+)[.)]\s+(.+)$/.exec(line);
    if (!match) {
      throw new PolicyDocumentError(
        `Each rule must be a numbered line like "1. ...". This line is not: "${line.slice(0, 60)}".`,
      );
    }

    const number = Number(match[1]);
    const content = match[2].trim();
    if (!Number.isInteger(number) || number < 1) {
      throw new PolicyDocumentError(
        `Rule numbers must be whole numbers starting at 1. Got "${match[1]}".`,
      );
    }
    if (seenLines.has(number)) {
      throw new PolicyDocumentError(
        `Rule number ${number} appears more than once.`,
      );
    }
    if (content.length > MAX_RULE_CHARS) {
      throw new PolicyDocumentError(
        `Rule ${number} is ${content.length} characters; keep each rule under ${MAX_RULE_CHARS}.`,
      );
    }

    seenLines.add(number);
    rules.push({ line: number, content });
  }

  if (rules.length === 0) {
    throw new PolicyDocumentError(
      'The document has no rules. Write one numbered rule per line, for example "1. Unopened goods may be returned within 14 days."',
    );
  }
  if (rules.length > MAX_RULES_PER_DOCUMENT) {
    throw new PolicyDocumentError(
      `The document has ${rules.length} rules; the limit is ${MAX_RULES_PER_DOCUMENT}.`,
    );
  }

  rules.sort((left, right) => left.line - right.line);
  return { title, rules };
}

/** A validation failure with a message that is safe to show the model. */
export class PolicyDocumentError extends Error {}

/** pgvector accepts a vector as text like `[0.1,0.2,...]`. */
export function vectorLiteral(vector: number[]): string {
  return JSON.stringify(vector);
}

export async function embedRules(
  embed: Embedder,
  rules: PolicyRule[],
): Promise<string[]> {
  const vectors = await embed(rules.map((rule) => rule.content));
  return vectors.map(vectorLiteral);
}

export type SqlQuery = { text: string; values: unknown[] };

// The nearest passages of the signed-in company only. `org_id = $1` is the
// explicit filter and row-level security repeats it in the database; the
// question comes from the caller, never the company. `<=>` is pgvector's
// cosine distance, so `1 - distance` is cosine similarity: higher is closer.
export const SEARCH_POLICY_PASSAGES = `select document_id,
       line,
       content,
       1 - (embedding <=> $2::vector) as similarity
from policy_passages
where org_id = $1
  and 1 - (embedding <=> $2::vector) >= $3
order by embedding <=> $2::vector
limit $4`;

export function buildPolicySearchQuery(
  orgId: string,
  queryEmbedding: number[],
  threshold: number,
  limit = RETRIEVAL_LIMIT,
): SqlQuery {
  return {
    text: SEARCH_POLICY_PASSAGES,
    values: [orgId, vectorLiteral(queryEmbedding), threshold, limit],
  };
}

export const SEARCH_PRODUCTS_BY_DESCRIPTION = `select p.product_id,
       p.name,
       p.description,
       c.name as category,
       p.list_price,
       1 - (p.description_embedding <=> $2::vector) as similarity
from products p
join categories c
  on c.org_id = p.org_id and c.category_id = p.category_id
where p.org_id = $1
  and p.description_embedding is not null
  and 1 - (p.description_embedding <=> $2::vector) >= $3
order by p.description_embedding <=> $2::vector
limit $4`;

export function buildProductSearchQuery(
  orgId: string,
  queryEmbedding: number[],
  threshold: number,
  limit = PRODUCT_RETRIEVAL_LIMIT,
): SqlQuery {
  return {
    text: SEARCH_PRODUCTS_BY_DESCRIPTION,
    values: [orgId, vectorLiteral(queryEmbedding), threshold, limit],
  };
}

// ------------------------- storing documents ----------------------------

export const UPSERT_POLICY_DOCUMENT = `insert into policy_documents (org_id, document_id, title, updated_at)
values ($1, $2, $3, now())
on conflict (org_id, document_id)
do update set title = excluded.title, updated_at = now()`;

export const DELETE_POLICY_PASSAGES = `delete from policy_passages
where org_id = $1 and document_id = $2`;

export const INSERT_POLICY_PASSAGE = `insert into policy_passages (org_id, document_id, line, content, embedding)
values ($1, $2, $3, $4, $5::vector)`;

export const LIST_PRODUCTS_TO_EMBED = `select product_id, description
from products
where org_id = $1 and description is not null
order by product_id`;

export const UPDATE_PRODUCT_DESCRIPTION_EMBEDDING = `update products
set description_embedding = $3::vector
where org_id = $1 and product_id = $2`;

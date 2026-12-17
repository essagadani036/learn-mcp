import { env } from "cloudflare:workers";
import {
  EMBEDDING_MODEL,
  assertEmbeddings,
  testEmbedder,
  type Embedder,
} from "./embedding-core";
import { thresholdFor, type EmbeddingMode } from "./retrieval";

// The embedding side of the Worker: which embedder runs, and the similarity
// threshold tuned for it. Question and passages always go through the same
// embedder (see ServerDeps.embedding and the tools in server.ts).

export type Embedding = {
  mode: EmbeddingMode;
  embed: Embedder;
  threshold: number;
};

// The test embedder is selected with EMBEDDING_MODE=test (set it in .dev.vars
// for a local run with no network). Deployed Workers keep "workers-ai".
function embeddingMode(): EmbeddingMode {
  const value = (env as unknown as Record<string, unknown>).EMBEDDING_MODE;
  return value === "test" ? "test" : "workers-ai";
}

// Workers AI, through the Worker's `AI` binding. @cf/baai/bge-m3 takes
// `{ text: string | string[] }` and returns `{ data: number[][], shape }`.
// The response is validated before anything uses it: every vector must have
// the 1,024 dimensions the `vector(1024)` columns expect.
async function workersAiEmbedder(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const result = await env.AI.run(EMBEDDING_MODEL, { text: texts });
  if (!("data" in result)) {
    throw new Error(
      `${EMBEDDING_MODEL} returned no embeddings (it answered with ${"response" in result ? "a reranking response" : "an unexpected shape"}).`,
    );
  }
  return assertEmbeddings(texts, result.data);
}

/**
 * The binding the tools use: the real model by default, the deterministic
 * test embedder when EMBEDDING_MODE=test. The threshold is chosen for the
 * embedder in use, because the two score on different scales; a valid
 * RETRIEVAL_THRESHOLD overrides it for tuning.
 */
export function defaultEmbedding(): Embedding {
  const mode = embeddingMode();
  return embeddingFor(mode);
}

export function embeddingFor(mode: EmbeddingMode): Embedding {
  // Optional tuning override in .dev.vars (0 to 1); absent or empty uses the
  // tuned default for the embedder in use.
  const override = (env as unknown as Record<string, unknown>)
    .RETRIEVAL_THRESHOLD;
  const threshold =
    typeof override === "string" || typeof override === "number"
      ? thresholdFor(mode, override)
      : thresholdFor(mode);

  return {
    mode,
    embed: mode === "test" ? testEmbedder : workersAiEmbedder,
    threshold,
  };
}

/** The deterministic test embedder, for tests and local runs. */
export function testEmbedding(): Embedding {
  return embeddingFor("test");
}

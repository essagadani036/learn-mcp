// Picks the embedder for the Node scripts, matching src/embed.ts: the real
// model over Workers AI by default, or the deterministic test embedder when
// EMBEDDING_MODE=test (no network and no token).

import { testEmbedder, type Embedder } from "../../src/embedding-core.ts";
import { thresholdFor, type EmbeddingMode } from "../../src/retrieval.ts";
import { createWorkersAiEmbedder } from "./workers-ai-rest.ts";

export type ScriptEmbedding = {
  mode: EmbeddingMode;
  embed: Embedder;
  threshold: number;
};

export function chooseScriptEmbedding(): ScriptEmbedding {
  const mode: EmbeddingMode =
    (process.env as Record<string, string | undefined>).EMBEDDING_MODE ===
    "test"
      ? "test"
      : "workers-ai";
  const threshold = thresholdFor(mode, process.env.RETRIEVAL_THRESHOLD);

  if (mode === "test") {
    return { mode, embed: testEmbedder, threshold };
  }

  const apiToken = process.env.WORKERS_AI_API_TOKEN;
  if (!apiToken) {
    throw new Error(
      "WORKERS_AI_API_TOKEN is not set. Put a Workers AI API token in .dev.vars (do not name it CLOUDFLARE_API_TOKEN, which Wrangler reads), or run with EMBEDDING_MODE=test for the deterministic test embedder.",
    );
  }

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID is not set. Put your Cloudflare account id in .dev.vars, or run with EMBEDDING_MODE=test.",
    );
  }

  return {
    mode,
    embed: createWorkersAiEmbedder({ accountId, apiToken }),
    threshold,
  };
}

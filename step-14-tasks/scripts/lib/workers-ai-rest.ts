// Calls Workers AI's REST API for the embed script and the eval script, when
// they run on your machine with the real model. The Worker itself uses the
// `AI` binding (src/embed.ts); this is the same model over HTTPS, authorised
// with WORKERS_AI_API_TOKEN from the git-ignored .dev.vars.

import {
  EMBEDDING_MODEL,
  assertEmbeddings,
  type Embedder,
} from "../../src/embedding-core.ts";

const BATCH_SIZE = 50;

export function createWorkersAiEmbedder(options: {
  accountId: string;
  apiToken: string;
}): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/ai/run/${EMBEDDING_MODEL}`;

  return async (texts: string[]): Promise<number[][]> => {
    const vectors: number[][] = [];

    for (let start = 0; start < texts.length; start += BATCH_SIZE) {
      const batch = texts.slice(start, start + BATCH_SIZE);
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: batch }),
      });

      const body = (await response.json().catch(() => null)) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
        result?: { data?: unknown };
      } | null;

      if (!response.ok || !body?.success) {
        const detail =
          body?.errors
            ?.map((error) => error.message)
            .filter(Boolean)
            .join("; ") ?? `HTTP ${response.status}`;
        throw new Error(
          `Workers AI (${EMBEDDING_MODEL}) request failed: ${detail}. Check WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .dev.vars.`,
        );
      }

      vectors.push(...assertEmbeddings(batch, body.result?.data));
    }

    return vectors;
  };
}

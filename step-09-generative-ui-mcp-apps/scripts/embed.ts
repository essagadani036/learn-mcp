// Loads the sales policy documents and product descriptions for each company
// in policies/, embeds their passages through Workers AI (or the deterministic
// test embedder with EMBEDDING_MODE=test) and stores them in the shared Neon
// database. Run it with:
//
//   npm run embed
//
// The owner connection string comes from .dev.vars (DATABASE_URL). The Worker
// never sees it: the Worker searches through Hyperdrive as app_connector under
// forced row-level security.

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { chooseScriptEmbedding } from "./lib/choose-embedding.ts";
import {
  DELETE_POLICY_PASSAGES,
  LIST_PRODUCTS_TO_EMBED,
  UPSERT_POLICY_DOCUMENT,
  INSERT_POLICY_PASSAGE,
  UPDATE_PRODUCT_DESCRIPTION_EMBEDDING,
  embedRules,
  parsePolicyDocument,
  vectorLiteral,
} from "../src/retrieval.ts";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error(
    "DATABASE_URL is not set. Put the owner connection string in .dev.vars.",
  );
  process.exit(1);
}

// One folder per company, named by its organization id: policies/<orgId>/*.md.
// To add policies for your own signed-in company, copy a folder to
// policies/<your-org-id>/ and run `npm run embed` again.
const policiesRoot = join(process.cwd(), "policies");
const companies = (await readdir(policiesRoot, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
if (companies.length === 0) {
  console.error("No company folders found under policies/.");
  process.exit(1);
}

const { mode, embed } = chooseScriptEmbedding();

const client = new Client({ connectionString });
client.on("error", (error) =>
  console.error("Postgres connection error:", error),
);
await client.connect();

try {
  for (const company of companies) {
    const directory = join(policiesRoot, company);
    const files = (await readdir(directory))
      .filter((file) => file.endsWith(".md"))
      .sort();
    if (files.length === 0) {
      console.log(`${company}: no .md policy files, skipping.`);
      continue;
    }

    await client.query("begin");
    try {
      await client.query("set local search_path to public");
      // Forced row-level security applies to the owner too, so name the
      // company for this transaction before reading or writing its rows.
      await client.query("select set_config('app.tenant_id', $1, true)", [
        company,
      ]);

      let passageCount = 0;
      for (const file of files) {
        const text = await readFile(join(directory, file), "utf8");
        const parsed = parsePolicyDocument(text);
        const title = parsed.title ?? file.replace(/\.md$/, "");
        const vectorLiterals = await embedRules(embed, parsed.rules);

        await client.query(UPSERT_POLICY_DOCUMENT, [company, file, title]);
        await client.query(DELETE_POLICY_PASSAGES, [company, file]);
        for (let index = 0; index < parsed.rules.length; index += 1) {
          const rule = parsed.rules[index]!;
          const vector = vectorLiterals[index]!;
          await client.query(INSERT_POLICY_PASSAGE, [
            company,
            file,
            rule.line,
            rule.content,
            vector,
          ]);
        }
        passageCount += parsed.rules.length;
      }

      const productRows = (
        await client.query(LIST_PRODUCTS_TO_EMBED, [company])
      ).rows as Array<{ product_id: number; description: string }>;

      if (productRows.length > 0) {
        const descriptions = productRows.map((row) => row.description);
        const vectors = await embed(descriptions);
        for (let index = 0; index < productRows.length; index += 1) {
          await client.query(UPDATE_PRODUCT_DESCRIPTION_EMBEDDING, [
            company,
            productRows[index]!.product_id,
            vectorLiteral(vectors[index]!),
          ]);
        }
      }

      await client.query("commit");
      console.log(
        `${company}: ${files.length} document(s), ${passageCount} passage(s), ${productRows.length} product description(s) embedded (${mode}).`,
      );
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    }
  }
} finally {
  await client.end().catch(() => {});
}

Live URL: https://learn-mcp-step-08.essagadani.workers.dev/mcp

# Step 08 notes: Search by meaning with pgvector

Search by meaning on Neon with pgvector: policy documents and product descriptions are split into passages, embedded with Workers AI's `bge-m3` (1,024 dimensions), and stored in the same Neon databases under the same forced row-level security as every other business table. The tools cite the document and line they used, or abstain when nothing is close enough.

## What was added

- Migration `011_pgvector_passages.sql`: enables `vector`, creates `policy_documents` and `policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`) with forced RLS and `USING`/`WITH CHECK` policies; adds `products.description` (one plain sentence per sample product) and `products.description_embedding vector(1024)`; updates `seed_company` to copy descriptions.
- Migration `012_pgvector_hnsw_index.sql`: HNSW indexes using `vector_cosine_ops` on both embedding columns.
- `src/embedding-core.ts`: shared embedding rules (`@cf/baai/bge-m3`, 1,024 dimensions validated on every vector), deterministic test embedder for tests/CI, cosine similarity.
- `src/embed.ts`: Worker-side embedder; `AI` binding for the real model, `EMBEDDING_MODE=test` for the deterministic test embedder, per-mode similarity threshold.
- `src/retrieval.ts`: numbered-rule document splitter (one passage per rule, line = rule number), tenant-scoped pgvector SQL, thresholds.
- `src/server.ts`: `search_sales_policy` (cites document, line and similarity; abstains below threshold), `find_products` (semantic catalog search), `add_policy_document` (admin only; replaces a document's previous passages in one transaction; embeds through the Worker's `AI` binding).
- `policies/demo-company/*.md` and `policies/matrix-company-b/*.md`: discounts, returns and credit terms for two companies. `demo-company` caps discounts at 15% without a director's written approval; `matrix-company-b` caps them at 25%.
- `scripts/embed.ts` (`npm run embed`): reads every folder under `policies/<org-id>/`, splits each `.md` file and embeds rules and product descriptions into Neon through the owner connection. Real model by default via `WORKERS_AI_API_TOKEN` (not `CLOUDFLARE_API_TOKEN`, which Wrangler reads for deploys) and `CLOUDFLARE_ACCOUNT_ID`; `EMBEDDING_MODE=test` uses the test embedder.
- `evals/retrieval.json`: 12 fixed questions, 6 per company (5 answerable, 1 abstain), each with expected document and line or `abstain`.
- `scripts/eval-retrieval.ts` (`npm run eval:retrieval`): runs the same tenant-scoped query as the tool and reports found-in-top-three and correct abstentions; exits non-zero below the targets.
- `test/retrieval.test.ts`: pure test-embedder retrieval gate (no network) for CI, splitter and dimension tests, and database tests for citations, abstention, admin-only writes, replacement, cross-tenant isolation, products, RLS/vector column/index checks and the dedicated-tier database.
- `test/query-check.test.ts`: the retrieval queries and the product-list query join the check that every business read filters by `org_id = $1`.

## Setup in this environment

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-08` (deployed at `https://learn-mcp-step-08.essagadani.workers.dev`) |
| Shared Neon database | `learn_mcp_step_08` |
| Dedicated-tier Neon database | `learn_mcp_step_08_enterprise` |
| KV namespace | `learn-mcp-step-08-cache` |
| Auth D1 database | `learn-mcp-step-08-auth` |
| Hyperdrive (shared) | `learn-mcp-step-08-db` |
| Hyperdrive (enterprise) | `learn-mcp-enterprise-db-step-08` |

`npm run db:migrate:all` applies migrations 001 to 012 to both Neon databases. The two Hyperdrive configs have query caching off.

## Why one model on both sides

A question and a passage are only comparable if the same embedding model produced both vectors: each model has its own vector space and numbering, so cosine distance between vectors from two different models (even with the same length) is meaningless. Both sides use `@cf/baai/bge-m3` in the real path, and both sides use the deterministic test embedder in tests and CI. Stored passages must match the embedder mode used to query them, so run `npm run embed` in the same mode as the server: default `workers-ai` for the deployed Worker, `EMBEDDING_MODE=test` for a local test-mode run.

## Retrieval eval

```bash
npm run embed              # real Workers AI model, reads WORKERS_AI_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
npm run eval:retrieval     # same query as search_sales_policy
```

Result with the real model (`workers-ai`, threshold **0.5**):

- Found in top three: **10/10 (100%)**, target 10/10
- Correct abstentions: **2/2 (100%)**, target 2/2
- Answerable questions' top similarity scores: 0.755 to 0.848
- Off-topic questions' best (wrong) similarity: 0.450 for `demo-company`, 0.455 for `matrix-company-b`, both below the threshold

Per-question top results (expected → top match, similarity):

| Company | Question | Expected | Top result | Similarity |
| --- | --- | --- | --- | --- |
| demo-company | repeat customer, 50 units discount | discounts.md line 3 | discounts.md line 3 | 0.755 |
| demo-company | discount without director approval | discounts.md line 4 | discounts.md line 4 | 0.848 |
| demo-company | opened food and beverage returns | returns.md line 2 | returns.md line 2 | 0.808 |
| demo-company | established customer, 30-day credit | credit-terms.md line 2 | credit-terms.md line 2 | 0.819 |
| demo-company | invoice unpaid after 60 days | credit-terms.md line 4 | credit-terms.md line 4 | 0.779 |
| demo-company | cold storage rooms installation | abstain | abstain (best 0.450) | — |
| matrix-company-b | new customer first order discount | discounts.md line 2 | discounts.md line 2 | 0.767 |
| matrix-company-b | units for 20% volume discount | discounts.md line 3 | discounts.md line 3 | 0.778 |
| matrix-company-b | return window, unopened goods | returns.md line 1 | returns.md line 1 | 0.803 |
| matrix-company-b | faulty goods report deadline | returns.md line 3 | returns.md line 3 | 0.841 |
| matrix-company-b | accounts overdue over 30 days | credit-terms.md line 4 | credit-terms.md line 4 | 0.797 |
| matrix-company-b | refrigerated trucks for flower shops | abstain | abstain (best 0.455) | — |

Threshold tuning: 0.5 sits between the highest off-topic score (0.455) and the lowest answerable top score (0.755). `RETRIEVAL_THRESHOLD` (optional in `.dev.vars`) overrides it for experiments; `src/retrieval.ts` sets a separate threshold for the test embedder (0.25), whose scores are on a different scale.

Test-embedder gate for CI: `test/retrieval.test.ts` embeds the same `policies/` files and runs the same 12 questions with the deterministic test embedder, with no network or database. It asserts all 10 answerable questions are found and both off-topic questions abstain at the test threshold (0.25), and fails if the eval set's expected lines drift from the policy files.

Hybrid search was not added. The sample catalog has no product codes or SKUs and all ten answerable questions are found semantically; search by words beside search by meaning is worth adding only when the question set includes exact codes and shows it helps (then add a `websearch_to_tsquery`/`ILIKE` path beside the vector query and measure the merged results).

## EXPLAIN and when an HNSW index matters

`pgvector` version 0.8.7 in these databases. With 30 passages in `policy_passages` (15 for `demo-company`), `EXPLAIN (ANALYZE, COSTS, BUFFERS)` on the policy search shows:

```text
Limit (cost=11.33..11.33 rows=3)
  -> Sort (top-N heapsort by embedding <=> $1)
     -> Bitmap Heap Scan on policy_passages
        Recheck Cond: (org_id = 'demo-company'::text)
        -> Bitmap Index Scan on policy_passages_pkey (org_id)
```

The planner does **not** use `policy_passages_embedding_hnsw` at this size: a company's 15 rows fit in one heap page, and an exact filter + top-3 sort costs about 0.18 ms (`Execution Time: 0.177 ms`, 96 shared buffer hits). Forcing `enable_sort = off` shows the HNSW index is usable (`Index Scan using policy_passages_embedding_hnsw`, `Order By: embedding <=> $1`, `Filter: org_id = ...`), but its estimated cost is 92.64 to 174.22 versus 11.33 for the exact scan, so the planner rightly keeps the scan while the table is tiny.

When passages grow to thousands per database, scanning and sorting every company row grows linearly while the HNSW index scan stays roughly bounded (it visits roughly `ef_search` candidates in the graph), so the planner switches to the index. Re-check with `EXPLAIN (ANALYZE)` after bulk loading and after changing `hnsw.ef_search` (default 40). Two caveats to measure when it starts being used: HNSW returns approximate nearest neighbours, and with forced RLS plus an `org_id` filter, a tenant with a small share of a large shared table may get fewer candidates than expected unless iterative scan is enabled (`SET hnsw.iterative_scan = relaxed_order` or `strict_order` on pgvector 0.8+). The index also copies every vector and adds work to each insert or update.

## Storage and Workers AI cost per thousand passages

- One embedding is 1,024 floats × 4 bytes = **4 KiB**; pgvector stores it externally (TOAST), with a small pointer in the row.
- Measured at this step's size: `policy_passages` (30 rows) uses 472 kB total including 264 kB of indexes (HNSW 248 kB); `products` (10 rows) uses 240 kB including 128 kB of indexes (HNSW 96 kB). The main heap files are one page each because the vectors live in TOAST. Budget roughly **10 to 16 kB per passage including its row, TOAST chunks and HNSW index copy** (about 10 to 16 MB per 1,000 passages; products are similar plus their description text). That stays inside the existing Neon database, so there is no separate vector database bill.
- Workers AI `bge-m3` pricing (Cloudflare docs, December 2026): 1,075 neurons per million input tokens and $0.012 per million input tokens on the pricing page ($0.0118 on the model page), billed at $0.011 per 1,000 neurons with a free allocation of 10,000 neurons per day.
- A policy rule is roughly 25 tokens. 1,000 passages ≈ 25,000 tokens = 0.025 million tokens → 0.025 × 1,075 ≈ **26.9 neurons ≈ $0.0003 per 1,000 passages**, well under a tenth of a cent. The free daily allowance (10,000 neurons) covers about 9.3 million tokens, roughly 370,000 passages of that length per day. Embeddings are computed once when loading documents or calling `add_policy_document`; each search embeds only the short question (~15 tokens ≈ 0.016 neurons ≈ $0.0000002).

## Trying it in Claude and ChatGPT

Deployed on 17 December 2026: remote D1 migrations `0001_auth.sql` and `0002_tenants.sql` applied to `learn-mcp-step-08-auth`, the Worker secret `BETTER_AUTH_SECRET` set, `BETTER_AUTH_URL` set to `https://learn-mcp-step-08.essagadani.workers.dev`, and `npm run deploy` published the Worker. `AI` is a binding in `wrangler.jsonc`, so the deployed Worker needs no API token for embeddings. The deployed endpoints answer: `POST /mcp` returns 401 with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp` (200), the authorization server metadata at `/.well-known/oauth-authorization-server/api/auth` is 200, `/api/auth/get-session` is 200, and `/login` is 200.

Prompts to try as a signed-in company (policies are loaded for the org ids `demo-company` and `matrix-company-b`; for your own Better Auth organization id, copy `policies/demo-company` to `policies/<your-org-id>/`, run `npm run db:seed -- <your-org-id>` for products if needed, and run `npm run embed` again, or add a document as an admin with `add_policy_document`):

1. Policy question in the user's own words: "A repeat customer wants to order 50 units of one product. What discount can I offer them?" Expected: cites `discounts.md line 3` and says up to 10%.
2. Question the policies do not answer: "Do you install cold storage rooms for restaurants?" Expected: abstains and says the company's policies don't cover it, suggesting a manager.
3. Product search by meaning: "I need something for deep frying" or "something for keeping vaccines cold". Expected: `Cooking Oil 5L` or `Vaccine Fridge` from the product descriptions.
4. Same question, different companies: "What is the highest discount I can give without a director's written approval?" Expected: `demo-company` answers `discounts.md line 4` with 15%; `matrix-company-b` answers `discounts.md line 4` with 25%. Use two users in organizations whose ids are those orgs (connect each separately; there is no switch-company tool).

Save screenshots showing a cited answer and an abstention in Claude as `claude.png` and in ChatGPT as `chatgpt.png`.

## Tests

- `npm run typecheck`: passes (Wrangler generates types, TypeScript 7 checks with `noEmit`).
- `npm test`: all 5 test files pass (86 tests): step 6/7 suites plus `test/retrieval.test.ts`. The pure tests and the test-embedder retrieval gate need no network and no Cloudflare login; `vitest.config.ts` sets `remoteBindings: false`.
- Database tests in `test/retrieval.test.ts` run when `.dev.vars` points at the migrated step 8 databases (`npm run db:migrate:all` first). They use their own orgs (`retrieval-org-a`, `retrieval-org-b`, `retrieval-enterprise-org`) and clean them up before and after; they exercise `add_policy_document` (admin only, replacement, validation errors), `search_sales_policy` citations and abstention, `find_products`, cross-tenant isolation under forced RLS (including a write with another company's id refused by `WITH CHECK`), schema checks (vector(1024), forced RLS, HNSW indexes), and the dedicated-tier database.
- `test/server.test.ts` seeds `matrix-company-b` products when it runs, so after a full `npm test` re-run `npm run embed` to embed those products too (they are created with descriptions but null `description_embedding`).

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:

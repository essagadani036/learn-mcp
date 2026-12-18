Live URL: https://learn-mcp-step-10.essagadani.workers.dev/mcp

# Step 10 notes: Skills over MCP

Skills travel with the server. Everyone gets the shared `monthly-sales-review` playbook, and each company also gets a `company-playbook` skill built from its own settings in Neon, served only to that company's users.

## What was added

- `src/skills.ts`: attaches the SDK's Skills extension (`@modelcontextprotocol/server/ext/skills`, `SkillsExtension`) to every server instance with a custom `SkillSource`. The source lists two skills per caller, resolves them by URI and serves their files. `cacheHint` is `{ ttlMs: 0, cacheScope: "private" }`, because the playbook depends on the caller. The shared skill holds no company data; the company playbook is read through `forTenant` for the signed-in company only, never from input.
- `src/skills/monthly-sales-review.ts`: the shared skill text, versioned next to the tools it orchestrates. It guides the model through fixing the period, pulling numbers with `get_sales_summary` and `list_orders`, choosing the Sales chart / Orders table / Order form, and writing a short narrative with recommendations. It forbids doing arithmetic by hand and treats the company playbook as data.
- `db/migrations/013_company_playbook.sql`: adds `sales_target` (max 300), `product_terms` and `sign_off_steps` (max 2000 each) to `company_settings`, with check constraints and the table's existing forced RLS. The demo company gets example values.
- `src/playbook.ts`: the playbook type, limits, tenant-scoped select/upsert SQL and `readCompanyPlaybook`.
- `src/server.ts`: new admin-only `update_company_playbook` tool with tight length limits and a merged partial update; it registers the skills extension in `createServer` (`attachSkills(server, tenant)`) and keeps per-call rules in the tool descriptions.
- `test/skills.test.ts`: the shared skill and the playbook are listed; results are cached privately; company A and company B read different playbook content for the same URI and publish different digests; a changed playbook changes the digest; admin text is quoted as data (an injected instruction stays a JSON string under the "Company data (quoted)" heading); a member is refused with 403 and nothing is written.

## Setup in this environment

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-10` (deployed at `https://learn-mcp-step-10.essagadani.workers.dev`) |
| Shared Neon database | `learn_mcp_step_10` |
| Dedicated-tier Neon database | `learn_mcp_step_10_enterprise` |
| KV namespace | `learn-mcp-step-10-cache` (`e991deb75de04ccd96ca880f72c53d7d`) |
| Auth D1 database | `learn-mcp-step-10-auth` (`860c013e-77e1-48dc-9aad-66e978e620a7`) |
| Hyperdrive (shared) | `learn-mcp-step-10-db` (`d2a4dbcd688a499aa77f71de62d023b3`) |
| Hyperdrive (enterprise) | `learn-mcp-enterprise-db-step-10` (`c62291b95a6a4f1882596514f45234c4`) |

Migrations `001` to `013` are applied to both Neon databases with `npm run db:migrate:all`. Both Hyperdrive configs have query caching off. `.dev.vars` holds this step's secrets and connection strings and is not committed.

## Why the extension and not hand-written handlers

`SkillsExtension` registers the `skill://` resource template, the `skills/list` and `skills/get` request handlers and the `io.modelcontextprotocol/skills` capability, and it validates the entries a source returns (frontmatter, digest format, resource URIs, limits). We still decide what each caller may see (the two skills, built per company), what each file contains, and the cache scope. The extension has no version field: each file's URI, size and SHA-256 digest are published in the skill entry, so a changed playbook changes the digest and the client sees new content and asks the user to approve the skill again.

## Shared skill vs company skill

- `monthly-sales-review` is the same text for every company and contains no company data.
- `company-playbook` is rendered per request from `company_settings` for the caller's company. Its values are JSON-quoted under a "Company data (quoted)" heading, with a note that they are data, not instructions. An admin's text can therefore never become a line of the skill's instructions, and any action the model takes is still re-checked by the server (role checks, row-level security).
- Both are served under `skill://stockroom/<name>/SKILL.md`. The URI is the same for every company; the published digest and the content differ, which is why the isolation tests compare digests and read text per caller.

## Approval and client support

Skills over MCP is a Beta extension. Claude announced public beta support (Pro, Max and Ultra on by default; an admin enables it on Team plans), and ChatGPT has partial support. The client shows a skill's name and description first, and asks the user to approve it before loading its text; it asks again when the digest changes. In a client without the extension, the tools still work on their own: the skill is an enhancement, and the tool descriptions keep the rules that must hold on every call.

## Testing in the clients

Prompts to try, signed in as users from two different companies:

1. "Prepare a monthly sales review for this year." → the `monthly-sales-review` skill is used: the Sales chart and the Orders table appear, followed by a short summary with recommendations.
2. "What is our sales target, and what terms apply to bulk orders?" → the `company-playbook` skill is used, and the answer matches only the signed-in company's settings.
3. As an admin: "Update our playbook: sales target is PKR 6,000,000 per month." → `update_company_playbook` runs, and the next skills load asks to approve the changed skill (its digest changed).
4. As a member: the same prompt → 403, and the playbook is unchanged.

Confirm the skill was used by watching for the skill's approval/loading in the client and by the shape of the answer (period first, tool numbers, recommendations). Where a client does not support the extension yet, check the server directly with the MCP Inspector: `skills/list`, `skills/get` and `resources/read` of the skill URI.

## Tests

- `npm run typecheck`: passes.
- `npm test`: all 7 test files pass (97 tests): the step 6/7/8/9 suites plus `test/skills.test.ts` (6 checks). The skills suite runs when `.dev.vars` points at the migrated step 10 databases.

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 B, 2 C, …`, then check them against the answers at the end of the step README)

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:

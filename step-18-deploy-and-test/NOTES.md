Live URL: (to fill in after the first deploy; `/mcp` on the staging and production Workers)

# Step 18 notes: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT

This step takes the step-17 server to production: separate environments, a
CI/CD pipeline that gates each deploy on the tests and the eval set, a
cross-client test plan and a release checklist with a rollback. The server is
the same 28 tools, two skills and four widgets as step 17.

## What was added

- The step-17 code copied into `step-18-deploy-and-test/` and renamed
  everywhere (`learn-mcp-step-18`, its queues, its Workflow). No code is
  imported across step folders.
- `wrangler.jsonc`: an `ENVIRONMENT` var, and `env.staging` and
  `env.production` blocks. Wrangler does not inherit bindings or vars into a
  named environment, so each block repeats them. Queues and the Workflow are
  named per environment so staging and production never consume each other's
  messages.
- `src/names.ts`: `resourceName(env, suffix)`, which builds the same
  per-environment queue names the config uses. `src/import-service.ts` uses it
  instead of the fixed constants when it decides which consumer a batch
  belongs to, so a staging batch is never handled as a production one.
- `package.json`: `deploy:staging` and `deploy:production` scripts.
- `scripts/evals.ts`: `--min-pass-rate=0.85`, which exits 1 when the overall
  eval pass rate is below the minimum, so CI can block a release on it.
- `.github/workflows/step-18-ci.yml`: tests on every push and pull request;
  on `main`, a staging deploy, then the eval gate against staging (Anthropic
  API key as a CI secret), then a production deploy only from a manual
  `workflow_dispatch` through the `production` GitHub environment, whose
  required reviewer is the approval.
- `MANUAL-TEST-PLAN.md`: every tool, skill and widget checked in claude.ai,
  Claude Desktop and ChatGPT, with the result marks and a sign-off table.
- `RELEASE.md`: the release checklist, the gradual-rollout commands, what to
  watch after each release and the rollback procedure (plus a practice
  rollback).

## Account limits

The free plan's resource counts are reached, so as in step 17 the staging and
production environments reuse the account's existing KV namespace, D1 sign-in
database and Hyperdrive config. Queues, Workflows, Durable Objects, vars and
secrets are per environment. The comments in `wrangler.jsonc` mark each reused
resource: replace it with a per-environment one before an environment holds
real customer data, or staging and production share data.

## What I still have to do by hand

- Create the per-environment resources when the plan allows it (KV, D1,
  Hyperdrive for a staging and a production Neon branch), then paste their IDs
  into `wrangler.jsonc`.
- Deploy staging once (`npm run deploy:staging`) so its queues exist, then set
  its secrets:
  `npx wrangler secret put BETTER_AUTH_SECRET --env staging` and the same for
  `CONFIRMATION_SECRET` (and for production).
- Add the repository secrets the workflow reads: `CLOUDFLARE_API_TOKEN`,
  `CLOUDFLARE_ACCOUNT_ID`, `NEON_DATABASE_URL`, `CONNECTOR_DB_PASSWORD`,
  `HYPERDRIVE_LOCAL_CONNECTION_STRING`, `STAGING_MCP_URL`,
  `STAGING_MCP_ACCESS_TOKEN` and `ANTHROPIC_API_KEY`.
- In GitHub, create the `staging` and `production` environments and add
  yourself as a required reviewer on `production`.
- Run `MANUAL-TEST-PLAN.md` on staging in all three clients and save
  `claude.png` and `chatgpt.png` here.
- Practise the rollback on staging (`RELEASE.md` section 7).

## Test results

(To fill in: the output of `npm run typecheck` and `npm test` in this folder.)

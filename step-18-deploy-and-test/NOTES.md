Live URL: https://learn-mcp-step-18-production.essagadani.workers.dev/mcp
Staging URL: https://learn-mcp-step-18-staging.essagadani.workers.dev/mcp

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
  API key as a CI secret), then the production deploy through the `production`
  GitHub environment, whose required reviewer waits for manual approval. A
  manual `workflow_dispatch` on `main` with `deploy_production` ticked runs
  the same path.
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

## Deployment

- Staging: https://learn-mcp-step-18-staging.essagadani.workers.dev/mcp
  (version `23f59928-aa0a-4864-8ae5-0ecc7b745e9f`), deployed with
  `wrangler deploy --env staging --secrets-file ...` on 2026-12-24. It has
  its own four queues (`learn-mcp-step-18-staging-...`) and its
  `learn-mcp-step-18-staging-sales-report` Workflow.
- Production: https://learn-mcp-step-18-production.essagadani.workers.dev/mcp
  (version `f5917702-31df-4f06-9b73-cd3350bad6e1`), deployed with
  `wrangler deploy --env production --secrets-file ...` on 2026-12-24. It
  has its own four queues (`learn-mcp-step-18-production-...`) and its
  `learn-mcp-step-18-production-sales-report` Workflow.
- Each environment has its own randomly generated `BETTER_AUTH_SECRET` and
  `CONFIRMATION_SECRET`, set on the Worker with Wrangler. Only those two
  runtime secrets are listed under `secrets.required` in the environment
  blocks: `DATABASE_URL` and `ENTERPRISE_DATABASE_URL` are the local owner
  path for scripts and tests and are never set on a deployed Worker. The
  secrets files were kept outside the repo and deleted after the deploys.
- Both deployed Workers answer an unauthenticated `POST /mcp` with HTTP 401
  (`missing authorization header`) and serve
  `/.well-known/oauth-protected-resource` for their own origin. The auth
  flow, manual client pass and eval still need a signed-in user.

## What I still have to do by hand

- Create the per-environment resources when the plan allows it (KV, D1,
  Hyperdrive for a staging and a production Neon branch), then paste their IDs
  into `wrangler.jsonc`.
- Add the repository secrets the workflow reads: `CLOUDFLARE_API_TOKEN`,
  `CLOUDFLARE_ACCOUNT_ID`, `NEON_DATABASE_URL`, `CONNECTOR_DB_PASSWORD`,
  `HYPERDRIVE_LOCAL_CONNECTION_STRING`, `STAGING_MCP_URL`,
  `STAGING_MCP_ACCESS_TOKEN` and `ANTHROPIC_API_KEY`.
- In GitHub, create the `staging` and `production` environments and add
  yourself as a required reviewer on `production`.
- Point production at a custom domain when one is chosen: follow the comment
  in `wrangler.jsonc`'s `env.production` block, update `BETTER_AUTH_URL` to
  the new URL, and reconnect clients (tokens are bound to the old audience).
- Run `MANUAL-TEST-PLAN.md` on staging in all three clients and save
  `claude.png` and `chatgpt.png` here.
- Practise the rollback on staging (`RELEASE.md` section 7).

## Test results

- `npm run typecheck`: passes (the four widgets build, `wrangler types`,
  `tsc` and the widgets' `tsc`). The generated types now include the secrets
  for `staging` and `production` as well as the base environment.
- `npm test`: 14 test files passed, 221 passed and 1 skipped (the
  dedicated-tier test needs `HYPERDRIVE_ENTERPRISE`, which the account's
  Hyperdrive limit does not allow). It took 947 s (about 16 minutes) against
  the real Neon database; the database suites skip in CI when the database
  secrets are absent.
- `bash scripts/check-architecture.sh` (run with Git Bash; WSL's grep runs
  out of memory on this machine): all seven checks pass.
- `node scripts/evals.ts --dry-run`: validates the 30 prompts and sends
  nothing.
- `npx wrangler deploy --dry-run --env staging` and `--env production`: both
  pass with no configuration warnings.
- Staging and production are deployed (see Deployment above). With only the
  two runtime secrets required per environment, `npm run typecheck` passes
  again, and both deployed Workers answer an unauthenticated `POST /mcp`
  with HTTP 401 (`missing authorization header`).
- Not run here: the real eval run (needs `ANTHROPIC_API_KEY`, `MCP_URL` and
  a valid access token) and the manual client pass in Claude and ChatGPT.

## Practice questions

Practice: (write your answers here on one line, for example `Practice: 1 B, 2 C, 3 B, ...`, then check them against the answers at the end of the step README)

## Project defence

Add your project defence link here when recorded (see `SUBMITTING.md` section 10).

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:

# Release checklist

Run this for every production release of the Stockroom sales server. The
pipeline in `.github/workflows/step-18-ci.yml` automates the first two
sections; the rest is a person's job.

## 1. Before you release

- [ ] CI on `main` is green: typecheck, the Workers-runtime tests (including
      the cross-tenant suite against staging), the architecture check and the
      eval dry run.
- [ ] The eval gate against staging passed at or above its minimum pass rate
      (`npm run evals -- --min-pass-rate=0.85`; the artifact holds the full
      table).
- [ ] `MANUAL-TEST-PLAN.md` was run on staging in Claude, Claude Desktop and
      ChatGPT, with every ❌ fixed and every ⚠️ explained.
- [ ] Database migrations are backward compatible: the previous version must
      still work on the new schema, or a rollback will fail. Add columns and
      tables before you remove or rename anything.

## 2. Version and changelog

- [ ] The change is merged to `main` with a clear commit message.
- [ ] A short changelog entry says what changed for users and for the model
      (new tools, renamed fields, changed descriptions), and calls out any
      breaking change to a tool's name or output fields. Keep old fields for a
      while when you rename one.
- [ ] Upload the version without sending it traffic:

```bash
cd step-18-deploy-and-test
npm run build:widgets
npx wrangler versions upload --env production
```

  Wrangler prints the new version ID. Write it down.

## 3. Gradual rollout

Only for changes that are not migrations or Durable Object changes; those need
`wrangler deploy` (see the note at the end).

- [ ] Send 10% of traffic to the new version and watch it (section 5):

```bash
npx wrangler versions deploy --env production
# Interactive: pick the previous version and the new one, 90% / 10%.
```

- [ ] No new errors after 15 minutes: raise to 50%, then 100%:

```bash
npx wrangler versions deploy --env production
```

- [ ] A split deployment means two versions run at once, so keep the database
      compatible with both.

## 4. Deploy

- [ ] Merge the change to `main`. After the tests, the staging deploy and the
      eval gate pass, the `production` job waits at the protected
      `production` GitHub environment. Its required reviewer opens the run
      and approves the deploy.
- [ ] To run the pipeline by hand on `main`: GitHub → Actions → Step 18
      CI/CD → Run workflow, tick `deploy_production`. The `production`
      environment's required reviewer still approves it.
- [ ] Or deploy by hand from a reviewed `main`:

```bash
cd step-18-deploy-and-test
npm run deploy:production
```

- [ ] Set the production secrets once per environment (not in the repo):

```bash
npx wrangler secret put BETTER_AUTH_SECRET --env production
npx wrangler secret put CONFIRMATION_SECRET --env production
```

## 5. What to watch for the first hour

Check these in the Cloudflare dashboard (Workers & Pages →
`learn-mcp-step-18-production`):

- **Logs:** filter `"audit.tool_call"` and look at `errorType`
  (`unauthorized`, `rate_limited`, `tool_error`, `server_error`) and the
  response status. A new error type or a jump in one is a reason to roll back.
- **Traces:** the `mcp.request`, `mcp.tool_call`, `db.query`, `queue.message`
  and `workflow.sales_report` spans from step 17. Compare the slowest tool
  calls with the previous release.
- **Metrics:** requests, errors, 5xx rate and CPU time. Errors above the
  previous release's rate means roll back now, investigate after.
- **Queues:** the backlog and the dead-letter queues
  (`learn-mcp-step-18-production-order-imports-dlq` and `-events-dlq`).
  Messages arriving in a DLQ faster than usual is a sign the new version is
  failing to consume them.
- **Workflows:** failed `SalesReportWorkflow` runs.
- **Auth:** a spike in 401s usually means `BETTER_AUTH_URL` and the token
  audience disagree, or a client needs to reconnect.

## 6. Rollback

Roll back first and fix afterwards: a rollback restores the last good version
in one step, and a hotfix takes much longer.

```bash
cd step-18-deploy-and-test
npx wrangler rollback --env production
# Or: npx wrangler rollback <version-id> --env production
```

Or in the dashboard: Workers & Pages → the Worker → Deployments → the three
dots on the last good version → Rollback.

What a rollback does and does not do:

- It creates a new deployment at 100% traffic for the chosen version.
- Bindings and data (KV, D1, Hyperdrive, queue state, Durable Objects) are
  **not** reverted. If the new version migrated the database or changed a
  Durable Object class, the old code may not work on the new data. That is why
  migrations must be backward compatible.
- It cannot cross a Durable Object class lifecycle change, and cannot target
  a version whose KV namespace, queue or R2 bucket was deleted.
- You can roll back to the 100 most recent versions (and not to a deleted
  one).

After a rollback: say so in the incident notes, keep the failed version ID, and
fix the cause on `main` through the pipeline.

## 7. Practice rollback (do this once, on staging)

1. Note the current staging version: `npx wrangler versions list --env staging`.
2. Deploy a harmless change to staging (`npm run deploy:staging`).
3. Call a tool in the client to confirm the new version answers.
4. Roll back: `npx wrangler rollback --env staging`.
5. Call the same tool again, and check in the dashboard that the deployment
   is the version from step 1.
6. Write down how long it took and what you watched, in `NOTES.md`.

A rollback you have never practised is a procedure you don't have.

## Note on Durable Objects and migrations

This Worker binds a Durable Object (`USER_STATE`) and can have a pending
migration. `wrangler versions upload` does not apply a Durable Object
migration; `wrangler deploy` does (Wrangler 4.131.0 or later handles this).
For a release with a DO migration, deploy with `wrangler deploy` / the
`deploy_production` workflow input, and treat the migration as one-way: plan
the rollback around data, not just code.

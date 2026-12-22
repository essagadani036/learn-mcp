import { Client } from "pg";
import { env } from "cloudflare:workers";
import type { Tenant, Tier } from "./tenant";

type Options = {
  /** Wrap the work in a transaction. Defaults to true. */
  transaction?: boolean;
};

/**
 * Opens one connection through Hyperdrive, runs the function and closes it.
 *
 * Hyperdrive pools connections to Postgres for the many short-lived Worker
 * requests, so the Worker no longer opens a fresh server connection per call.
 *
 * The work runs in a transaction by default. Besides being atomic, that is how
 * the company is scoped: `set_config('app.tenant_id', ..., true)` lasts until
 * the transaction ends, so a pooled connection can never carry one company's
 * setting into the next request.
 */
async function withConnection<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
  options: Options = {},
): Promise<T> {
  const client = new Client({ connectionString });
  // A dropped connection emits an error event. Without a listener it becomes
  // an unhandled error and can take the request down with it.
  client.on("error", (error) =>
    console.error("Postgres connection error:", error),
  );

  await client.connect();

  const transactional = options.transaction ?? true;
  try {
    if (!transactional) return await run(client);

    await client.query("begin");
    await client.query("set local search_path to public, staging");
    const result = await run(client);
    await client.query("commit");
    return result;
  } catch (error) {
    if (transactional) {
      await client.query("rollback").catch(() => {});
    }
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * The tenant router: the one place that turns a tenant into a database
 * connection. Shared-tier companies use the shared Hyperdrive config;
 * dedicated-tier companies use their own. Tool code never knows which.
 */
function connectionStringFor(tier: Tier): string {
  // HYPERDRIVE_ENTERPRISE is omitted from this step's wrangler.jsonc (the
  // account reached its limit of 10 Hyperdrive configs), so it is read as an
  // optional binding: a dedicated-tier request gets the clear error below.
  const enterprise = (
    env as Env & { HYPERDRIVE_ENTERPRISE?: Hyperdrive }
  ).HYPERDRIVE_ENTERPRISE;
  const hyperdrive = tier === "dedicated" ? enterprise : env.HYPERDRIVE;

  if (!hyperdrive?.connectionString) {
    throw new Error(
      `The ${tier} database binding is not configured. Bind it in wrangler.jsonc (see the step README).`,
    );
  }
  return hyperdrive.connectionString;
}

/** A connection to the shared database, without a tenant set. */
export function withDatabase<T>(
  run: (client: Client) => Promise<T>,
  options: Options = {},
): Promise<T> {
  return withConnection(connectionStringFor("shared"), run, options);
}

/**
 * The migration and seed path: a direct connection as the owner role.
 * Only scripts and tests use this, never a tool request.
 */
export function withOwnerDatabase<T>(
  run: (client: Client) => Promise<T>,
  options: Options = {},
): Promise<T> {
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured.");
  }
  return withConnection(connectionString, run, options);
}

/**
 * Runs a tool's queries as the caller's company, on the database that
 * company's tier uses.
 *
 * The company comes from the verified token (the tenant), never from a tool
 * argument. Row-level security reads it with
 * current_setting('app.tenant_id', true), so every query in `run` sees only
 * that company's rows, even one that forgets its WHERE clause.
 */
export function forTenant<T>(
  tenant: Tenant,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  return withConnection(connectionStringFor(tenant.tier), async (client) => {
    // The third argument true makes the setting transaction-local: it ends
    // with the transaction, so the next request on this pooled connection
    // starts clean.
    await client.query("select set_config('app.tenant_id', $1, true)", [
      tenant.orgId,
    ]);
    return run(client);
  });
}

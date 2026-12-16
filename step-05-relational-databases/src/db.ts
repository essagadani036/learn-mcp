import { Client } from "pg";
import { env } from "cloudflare:workers";

type Options = {
  /** Wrap the work in a transaction. Defaults to true. */
  transaction?: boolean;
};

/**
 * Runs a function with one Postgres connection, then closes it.
 *
 * Workers do not keep a connection between requests the way a long-running
 * server does, so this step opens a connection per request. Step 6 adds
 * Hyperdrive, which pools connections for you.
 *
 * The work runs in a transaction by default. Besides being atomic, that is how
 * the schema is selected on a pooled Neon endpoint: `set local search_path`
 * lasts until the transaction ends, while a plain `set` is lost when the pooler
 * reuses the connection for someone else.
 */
export async function withDatabase<T>(
  run: (client: Client) => Promise<T>,
  options: Options = {},
): Promise<T> {
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not configured. Set it with `wrangler secret put DATABASE_URL` (and in .dev.vars locally).",
    );
  }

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
    await client.query("set local search_path to public");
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

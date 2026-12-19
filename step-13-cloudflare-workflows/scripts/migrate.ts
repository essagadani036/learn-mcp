// Applies the numbered SQL files in db/migrations/ in order, once each, and
// records them in a schema_migrations table. Run it with:
//
//   npm run db:migrate
//
// It reads DATABASE_URL from .dev.vars (see package.json), so the connection
// string never lives in the code.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put the Neon connection string in .dev.vars.");
  process.exit(1);
}

const client = new Client({ connectionString });
// Without a listener, a dropped connection becomes an unhandled error and can
// crash the process mid-migration.
client.on("error", (error) => console.error("Postgres connection error:", error));
await client.connect();

// A fresh Neon database may have no public schema yet.
await client.query("create schema if not exists public");

await client.query(`
  create table if not exists public.schema_migrations (
    filename text primary key,
    applied_at timestamptz not null default now()
  )
`);

const migrationsDir = join(process.cwd(), "db", "migrations");
const files = (await readdir(migrationsDir))
  .filter((file) => file.endsWith(".sql"))
  .sort();

const { rows } = await client.query<{ filename: string }>(
  "select filename from public.schema_migrations",
);
const applied = new Set(rows.map((row) => row.filename));

for (const file of files) {
  if (applied.has(file)) {
    console.log(`skip  ${file}`);
    continue;
  }

  const sql = await readFile(join(migrationsDir, file), "utf8");
  console.log(`apply ${file}`);

  // Each migration runs in its own transaction: it either applies fully or
  // not at all, and it is recorded only when it succeeded. The transaction
  // also carries the schema, which a pooled connection cannot keep otherwise.
  await client.query("begin");
  try {
    await client.query("set local search_path to public");
    await client.query(sql);
    await client.query(
      "insert into public.schema_migrations (filename) values ($1)",
      [file],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

await client.end();
console.log("Migrations are up to date.");

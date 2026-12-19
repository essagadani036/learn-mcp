// Creates the databases this step uses on the existing Neon branch, so each
// step (and each isolation tier) has its own tables. Run it against a database
// that already exists, for example:
//
//   node --env-file=../step-05-relational-databases/.dev.vars scripts/create-database.ts learn_mcp_step_08 learn_mcp_step_08_enterprise
//
// On a real Neon project, a branch per environment would replace this.
import { Client } from "pg";

const names = process.argv.slice(2);
if (names.length === 0) {
  console.error("Usage: create-database.ts <database-name> [...]");
  process.exit(1);
}

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

for (const name of names) {
  // Identifiers cannot be parameters, so allow only a plain lowercase name.
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`Not a safe database name: ${name}`);
  }

  const { rows } = await client.query(
    "select 1 from pg_database where datname = $1",
    [name],
  );

  if (rows.length === 0) {
    // CREATE DATABASE cannot run inside a transaction.
    await client.query(`create database ${name}`);
    console.log(`Created ${name}.`);
  } else {
    console.log(`${name} already exists.`);
  }
}

await client.end();

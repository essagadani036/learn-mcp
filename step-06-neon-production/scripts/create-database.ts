// One-off: creates the step-06 database on the existing Neon branch, so this
// step never shares tables with step 05. Run with:
//   node --env-file=../step-05-relational-databases/.dev.vars scripts/create-database.ts
import { Client } from "pg";

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const { rows } = await client.query(
  "select 1 from pg_database where datname = 'learn_mcp_step_06'",
);

if (rows.length === 0) {
  // CREATE DATABASE cannot run inside a transaction.
  await client.query("create database learn_mcp_step_06");
  console.log("Created learn_mcp_step_06.");
} else {
  console.log("learn_mcp_step_06 already exists.");
}

await client.end();

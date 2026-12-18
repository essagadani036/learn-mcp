// Copies the demo company's sales data into your own company, so your
// signed-in account sees it. Run it with your organization id:
//
//   npm run db:seed -- <org-id>
//
// Find your organization id in the auth database (the `organization` table of
// D1), or ask the server's list_company_members tool.

import { Client } from "pg";

const orgId = process.argv[2];
if (!orgId) {
  console.error("Usage: npm run db:seed -- <org-id>");
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put the Neon connection string in .dev.vars.");
  process.exit(1);
}

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres connection error:", error));
await client.connect();

try {
  await client.query("begin");
  await client.query("set local search_path to public");
  await client.query("select seed_company($1)", [orgId]);
  await client.query("commit");
  console.log(`Seeded the demo sales data into ${orgId}.`);
} catch (error) {
  await client.query("rollback").catch(() => {});
  throw error;
} finally {
  await client.end();
}

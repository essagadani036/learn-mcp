// Sets the connector role's password from .dev.vars, so the password is never
// written in a committed migration. Run it after the migrations:
//
//   npm run db:set-connector-password
//
// The Worker itself never runs this; it connects with the credentials stored
// in Hyperdrive (locally, the Hyperdrive local connection string).

import { Client } from "pg";

const password = process.env.CONNECTOR_DB_PASSWORD;
if (!password) {
  console.error("CONNECTOR_DB_PASSWORD is not set. Add it to .dev.vars.");
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put the owner connection string in .dev.vars.");
  process.exit(1);
}

const client = new Client({ connectionString });
client.on("error", (error) => console.error("Postgres connection error:", error));
await client.connect();

try {
  // escapeLiteral quotes the value safely; ALTER ROLE cannot take a parameter.
  await client.query(
    `alter role app_connector with password ${client.escapeLiteral(password)}`,
  );
  console.log("Set the password for app_connector.");
} finally {
  await client.end();
}

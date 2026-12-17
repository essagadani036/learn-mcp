// Applies every pending migration to every tenant database in one run.
//
// The tenant registry lives in D1, which a local script cannot read, so this
// script takes the databases from the environment: the shared database
// (DATABASE_URL) and, when present, the enterprise one
// (ENTERPRISE_DATABASE_URL). A deployment that adds tenant databases adds
// their connection strings here (or reads the registry through the Worker).
//
//   npm run db:migrate:all

import { execFileSync } from "node:child_process";

const targets: Array<[string, string | undefined]> = [
  ["shared", process.env.DATABASE_URL],
  ["enterprise", process.env.ENTERPRISE_DATABASE_URL],
];

for (const [name, connectionString] of targets) {
  if (!connectionString) {
    console.log(`skip  ${name} (no connection string)`);
    continue;
  }

  console.log(`\n== ${name} ==`);
  execFileSync(process.execPath, ["scripts/migrate.ts"], {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: connectionString },
  });
}

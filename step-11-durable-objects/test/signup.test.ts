import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_auth.sql?raw";
import userCompanyNameMigrationSql from "../migrations/0003_user_company_name.sql?raw";
import worker from "../src/index";

// Sign-up creates one personal company and makes the new user its admin. The
// optional companyName field names that company; without it, the hook falls
// back to "<name>'s company". These tests exercise the real Worker route and
// check the D1 rows Better Auth and the database hook write.

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

beforeAll(async () => {
  const userTable = await env.AUTH_DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user'",
  ).all();
  if (userTable.results.length === 0) {
    await env.AUTH_DB.exec(authMigrationSql);
  }

  const userColumns = await env.AUTH_DB.prepare(
    'PRAGMA table_info("user")',
  ).all<{ name: string }>();
  if (!userColumns.results.some((column) => column.name === "companyName")) {
    await env.AUTH_DB.exec(userCompanyNameMigrationSql);
  }
});

beforeEach(async () => {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("DELETE FROM member"),
    env.AUTH_DB.prepare("DELETE FROM organization"),
    env.AUTH_DB.prepare('DELETE FROM "user"'),
  ]);
});

describe("sign-up with a company name", () => {
  it("creates a personal company named from the browser sign-up form", async () => {
    const origin = env.BETTER_AUTH_URL;
    const response = await worker.fetch(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin,
        },
        body: new URLSearchParams({
          name: "Ayesha Khan",
          email: "ayesha@example.com",
          password: "password123",
          companyName: "Khan Distributors",
        }).toString(),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      user?: { email?: string; companyName?: string };
    };
    expect(body.user?.email).toBe("ayesha@example.com");
    expect(body.user?.companyName).toBe("Khan Distributors");

    const user = await env.AUTH_DB.prepare(
      'SELECT id, name, email, companyName FROM "user" WHERE email = ?1',
    )
      .bind("ayesha@example.com")
      .first<{ id: string; name: string; email: string; companyName: string }>();
    expect(user?.companyName).toBe("Khan Distributors");

    const membership = await env.AUTH_DB.prepare(
      `SELECT o.name AS organizationName, m.role AS role
       FROM member m
       JOIN organization o ON o.id = m."organizationId"
       WHERE m."userId" = ?1`,
    )
      .bind(user?.id)
      .first<{ organizationName: string; role: string }>();
    expect(membership).toEqual({
      organizationName: "Khan Distributors",
      role: "admin",
    });
  });

  it("falls back to the user's name when companyName is blank", async () => {
    const origin = env.BETTER_AUTH_URL;
    const response = await worker.fetch(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
        },
        body: JSON.stringify({
          name: "Bilal Ahmed",
          email: "bilal@example.com",
          password: "password123",
          companyName: "   ",
        }),
      }),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    const user = await env.AUTH_DB.prepare(
      'SELECT id FROM "user" WHERE email = ?1',
    )
      .bind("bilal@example.com")
      .first<{ id: string }>();

    const membership = await env.AUTH_DB.prepare(
      `SELECT o.name AS organizationName, m.role AS role
       FROM member m
       JOIN organization o ON o.id = m."organizationId"
       WHERE m."userId" = ?1`,
    )
      .bind(user?.id)
      .first<{ organizationName: string; role: string }>();
    expect(membership).toEqual({
      organizationName: "Bilal Ahmed's company",
      role: "admin",
    });
  });
});

describe("styled auth pages", () => {
  it("renders the sign-in and sign-up tabs with a company name field", async () => {
    const origin = env.BETTER_AUTH_URL;
    const response = await worker.fetch(
      new Request(`${origin}/login?client_id=test-client&sig=test`),
      env,
      ctx,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain('name="oauth_query"');
    expect(html).toContain('name="companyName"');
    expect(html).toContain("Create account and continue");
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("Plus Jakarta Sans");
  });
});

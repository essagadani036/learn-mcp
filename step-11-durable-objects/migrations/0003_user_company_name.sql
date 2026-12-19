-- 0003: Optional company name collected on sign-up.
--
-- Better Auth's additionalFields stores this on the user row. The database
-- hook in src/auth.ts reads it when it creates the user's personal company and
-- falls back to "<name>'s company" when it is empty.

alter table "user" add column "companyName" text;

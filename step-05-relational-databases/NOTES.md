Live URL: run `npm run deploy`, then put the printed `/mcp` URL here.

# Step 05 notes: Relational databases and normal forms

The step 4 server now has a real business database: Neon Postgres. Auth stays in D1, the KV notes are gone, and three read-only tools let the model explore and query a sales schema that this step takes from a flat spreadsheet to third normal form.

## The flat spreadsheet and its anomalies

`staging.flat_sales` (migration 001) is one row per order line, with the customer's name, email and city and the product's name, category and price repeated on every row. It is generated for one demo company, `demo-company`, with three planted problems:

- **Update anomaly:** customer 7 moved, and only half of their rows were updated, so the same email appears with two cities.
- **Update anomaly (price):** the same product's price drifts between rows.
- **Insert anomaly:** a product cannot be added to the catalog without inventing an order, because the product lives only in order rows.
- **Delete anomaly:** deleting an order can delete the last record of a customer or product.
- **1NF violation:** a few cells hold two products at once, "Rice 25kg, Tea 1kg".

## 1NF: one value per cell

- **Rule:** every cell holds one value, and there are no repeating groups.
- **Breaks it:** `flat_sales.product_name`, which holds several products in some rows.
- **Migration 002** splits those cells into one row per product (`string_to_array` + `unnest`). The demo catalog restores the category and price that the combined cell had hidden. 600 rows become more than 600.

## 2NF: depend on the whole key

- **Rule:** with a composite key, every other column depends on the whole key, not part of it.
- **Breaks it:** the 1NF table's key is `(order_id, product_name)`. `customer_name`, `customer_email` and `customer_city` depend only on `order_id`; `category` and the catalog price depend only on `product_name`.
- **Migration 003** creates `customers`, `categories` and `products`, each keyed by its own ID, and one row per fact. A customer's two cities collapse to one row (the latest), because a table cannot hold two cities for one customer.

## 3NF: no fact depends on another non-key column

- **Rule:** no non-key column depends on another non-key column.
- **Breaks it:** if an order also stored the customer's city, the city would depend on `customer_id`, not on `order_id`.
- **Migration 004** creates `orders` (customer reference only) and `order_items`.

## The copy on purpose

`order_items.unit_price` is the price at the time of sale. It duplicates `products.list_price` deliberately: a recorded sale must not change when the catalog price does. A test proves it: changing `products.list_price` leaves `order_items.unit_price` the same. That is a 3NF exception made for a reason.

## The design

Every table carries `org_id` in its key, and every foreign key includes it, so no row can point at another company's row (book lesson 19.7).

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--o{ order_items : contains
    products ||--o{ order_items : sold_as
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email UK
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name UK
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name UK
        numeric list_price
    }
    orders {
        text org_id PK
        text order_id PK
        bigint customer_id FK
        date ordered_at
    }
    order_items {
        text org_id PK
        text order_id PK, FK
        bigint product_id PK, FK
        integer quantity
        numeric unit_price
    }
```

Constraints: primary keys on every table, `NOT NULL` on every required column, `CHECK` on prices and quantities, `UNIQUE` on `(org_id, email)` and `(org_id, name)`, and composite foreign keys that include `org_id`.

## The tools

- `describe_schema`: reads `pg_class`, `pg_attribute` and `pg_constraint` and returns each public table's columns and its primary, unique and foreign keys. No sample rows, so the result stays small as the schema grows.
- `answer_business_question`: an enum of ten named questions (`monthly_revenue`, `top_products`, `best_customers`, ...). Each is fixed SQL, parameterized with the caller's `org_id` as `$1`. The model never sends SQL.
- `compare_designs`: runs the same metric against `staging.flat_sales` and the normalized tables, compares them by their first column and last numeric column, and reports the anomalies the flat table allows (two cities per customer, several prices per product, multi-valued cells).

All three are `readOnlyHint: true`.

## Migration runner

`scripts/migrate.ts` reads `db/migrations/*.sql` in filename order, applies each unapplied file in its own transaction, and records it in `schema_migrations`. It lives in the project because it is about ten lines, it uses the same `pg` driver as the server, and no extra tool has to be installed. `npm run db:migrate` runs it with `DATABASE_URL` from `.dev.vars`.

```bash
npm run db:migrate
npm run db:seed -- <your-org-id>   # copy the demo sales into your company
```

Your organization id is in the `organization` table of the auth D1 database (`npx wrangler d1 execute learn-mcp-step-05-auth --local --command 'select id, name from organization'`).

## Run, test, deploy

```bash
npm install
npm run dev
npm test
npm run typecheck
```

Tests run in the Workers runtime. The database tests need `DATABASE_URL` (a Neon branch made for the run, or a local Postgres) and are skipped without it. A mock would not catch a wrong SQL statement.

Before deploying, set `BETTER_AUTH_URL` in `wrangler.jsonc` to the Worker's URL, set both secrets, and deploy:

```bash
npx wrangler secret put DATABASE_URL
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Notes

- Workers do not keep a connection between requests, so each request opens one. Step 6 adds Hyperdrive for pooling.
- The Neon connection string is a secret: `.dev.vars` locally, a Wrangler secret deployed. Never in `wrangler.jsonc` or git.
- D1 holds sign-in data only; Neon holds business data. Each step has its own D1 database, and step 5 has its own Neon branch.
- With a pooled Neon endpoint, session settings do not stick (the pooler may hand the next statement a different connection), and startup parameters such as `search_path` are rejected. So `withDatabase` runs its work in one transaction and sets the schema with `set local search_path to public`.
- A fresh Neon database may have no `public` schema at all. The migration runner creates it before creating its own bookkeeping table.

## Reflection

Add these three lines before submitting, in your own words:

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:

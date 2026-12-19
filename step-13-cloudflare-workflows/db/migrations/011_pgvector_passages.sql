-- 011: Search by meaning with pgvector
--
-- Passages and their embeddings live in the same Neon database, under the same
-- forced row-level security as the rest of the business data. Every key starts
-- with org_id, so even before the policy runs a passage belongs to one company.
--
-- The embedding column is vector(1024): @cf/baai/bge-m3 returns 1,024 numbers,
-- and pgvector rejects a vector of any other length rather than truncating it.
-- Question and passage are embedded with that one model, so their vectors live
-- in the same space and cosine distance between them means something.

create extension if not exists vector;

create table policy_documents (
  org_id text not null,
  document_id text not null check (length(trim(document_id)) > 0),
  title text not null check (length(trim(title)) > 0),
  updated_at timestamptz not null default now(),
  primary key (org_id, document_id)
);

-- One row per rule (passage), with its line so every answer can cite
-- "returns.md line 4" and a person can check the source.
create table policy_passages (
  org_id text not null,
  document_id text not null,
  line integer not null check (line > 0),
  content text not null check (length(trim(content)) > 0),
  embedding vector(1024) not null,
  primary key (org_id, document_id, line),
  foreign key (org_id, document_id)
    references policy_documents (org_id, document_id) on delete cascade
);

alter table policy_documents enable row level security;
alter table policy_documents force row level security;
create policy tenant_isolation on policy_documents
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table policy_passages enable row level security;
alter table policy_passages force row level security;
create policy tenant_isolation on policy_passages
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert, update, delete on policy_documents, policy_passages to app_connector;

-- Products gain a plain description and its embedding, so the catalog can be
-- searched by meaning too. The description is one plain sentence per product.
alter table products add column description text;
alter table products add column description_embedding vector(1024);

-- The migration runs as the owner in one atomic transaction. Lifting FORCE
-- for this single update lets every company's existing products get a
-- description, and FORCE is back on before the transaction commits.
alter table products no force row level security;

update products
set description = case name
  when 'Rice 25kg' then 'A 25 kilogram sack of long-grain basmati rice for restaurants and family kitchens.'
  when 'Tea 1kg' then 'A one kilogram tin of black tea leaves for brewing hot tea.'
  when 'Cooking Oil 5L' then 'A five litre bottle of cooking oil for frying and everyday cooking.'
  when 'Sugar 10kg' then 'A ten kilogram bag of white granulated sugar for baking and beverages.'
  when 'Flour 20kg' then 'A twenty kilogram sack of wheat flour for baking bread and pastries.'
  when 'Milk Powder 1kg' then 'A one kilogram tin of powdered milk that keeps without refrigeration.'
  when 'Coffee 500g' then 'A 500 gram bag of roasted ground coffee for cafes and offices.'
  when 'Butter 250g' then 'A 250 gram block of salted butter for cooking and spreading.'
  when 'Olive Oil 1L' then 'A one litre bottle of extra virgin olive oil for salads and dressings.'
  when 'Biscuits 12-pack' then 'A pack of twelve boxes of sweet tea biscuits for shops and canteens.'
  else description
end
where description is null;

alter table products force row level security;

-- seed_company copies the demo company's products, so it copies their
-- descriptions too and seeded companies can use find_products as well.
create or replace function seed_company(target_org text)
returns void
language plpgsql
as $$
begin
  if target_org is null or length(trim(target_org)) = 0 then
    raise exception 'seed_company needs an organization id';
  end if;

  if target_org = 'demo-company' then
    return;
  end if;

  perform set_config('app.tenant_id', 'demo-company', true);

  drop table if exists seed_customers;
  create temp table seed_customers on commit drop as
    select name, email, city from customers where org_id = 'demo-company';

  drop table if exists seed_categories;
  create temp table seed_categories on commit drop as
    select name from categories where org_id = 'demo-company';

  drop table if exists seed_products;
  create temp table seed_products on commit drop as
    select p.name, c.name as category, p.list_price, p.description
    from products p
    join categories c on c.org_id = p.org_id and c.category_id = p.category_id
    where p.org_id = 'demo-company';

  drop table if exists seed_orders;
  create temp table seed_orders on commit drop as
    select o.order_id, cu.email, o.ordered_at
    from orders o
    join customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
    where o.org_id = 'demo-company';

  drop table if exists seed_order_items;
  create temp table seed_order_items on commit drop as
    select oi.order_id, p.name as product, oi.quantity, oi.unit_price
    from order_items oi
    join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
    where oi.org_id = 'demo-company';

  drop table if exists seed_flat_sales;
  create temp table seed_flat_sales on commit drop as
    select order_id, ordered_at, customer_name, customer_email, customer_city,
           product_name, category, unit_price, quantity
    from staging.flat_sales
    where org_id = 'demo-company';

  perform set_config('app.tenant_id', target_org, true);

  insert into customers (org_id, name, email, city)
  select target_org, name, email, city from seed_customers
  on conflict (org_id, email) do nothing;

  insert into categories (org_id, name)
  select target_org, name from seed_categories
  on conflict (org_id, name) do nothing;

  insert into products (org_id, category_id, name, list_price, description)
  select target_org, c.category_id, sp.name, sp.list_price, sp.description
  from seed_products sp
  join categories c on c.org_id = target_org and c.name = sp.category
  on conflict (org_id, name) do nothing;

  insert into orders (org_id, order_id, customer_id, ordered_at)
  select target_org, so.order_id, c.customer_id, so.ordered_at
  from seed_orders so
  join customers c on c.org_id = target_org and c.email = so.email
  on conflict (org_id, order_id) do nothing;

  insert into order_items (org_id, order_id, product_id, quantity, unit_price)
  select target_org, si.order_id, p.product_id, si.quantity, si.unit_price
  from seed_order_items si
  join products p on p.org_id = target_org and p.name = si.product
  on conflict (org_id, order_id, product_id) do nothing;

  if not exists (select 1 from staging.flat_sales where org_id = target_org) then
    insert into staging.flat_sales (
      org_id, order_id, ordered_at, customer_name, customer_email,
      customer_city, product_name, category, unit_price, quantity
    )
    select target_org, order_id, ordered_at, customer_name, customer_email,
           customer_city, product_name, category, unit_price, quantity
    from seed_flat_sales;
  end if;
end;
$$;

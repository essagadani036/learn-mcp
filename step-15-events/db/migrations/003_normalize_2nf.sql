-- 003: Second normal form (2NF)
--
-- Rule: in a table with a composite key, every other column depends on the
-- whole key, not just part of it.
--
-- The 1NF table's real key is (order_id, product_name): one order line.
-- What breaks 2NF:
--   * customer_name, customer_email and customer_city depend on order_id
--     alone, not on the product.
--   * category and the catalog price depend on product_name alone.
-- So the customer is stored once per order line, and the product once per
-- line, even though each is one fact.
--
-- Fix: one table per thing, keyed by its own identifier, and a reference from
-- the order line. Each table below carries `org_id` in its key, so two
-- companies can never share a row (book lesson 19.7).

create table customers (
  org_id text not null,
  customer_id bigint generated always as identity,
  name text not null,
  email text not null,
  city text not null,
  primary key (org_id, customer_id),
  unique (org_id, email)
);

-- One row per customer. `distinct on` keeps one row per email: the customer's
-- latest known city, because a table cannot hold two cities for one customer.
insert into customers (org_id, name, email, city)
select distinct on (org_id, customer_email)
  org_id,
  customer_name,
  customer_email,
  customer_city
from staging.flat_sales_1nf
order by org_id, customer_email, ordered_at desc, row_id desc;

create table categories (
  org_id text not null,
  category_id bigint generated always as identity,
  name text not null check (length(trim(name)) > 0),
  primary key (org_id, category_id),
  unique (org_id, name)
);

insert into categories (org_id, name)
select distinct org_id, category
from staging.flat_sales_1nf;

create table products (
  org_id text not null,
  product_id bigint generated always as identity,
  category_id bigint not null,
  name text not null,
  list_price numeric(10, 2) not null check (list_price >= 0),
  primary key (org_id, product_id),
  unique (org_id, name),
  -- The organization is part of the reference too, so a product can only
  -- point at a category of its own company.
  foreign key (org_id, category_id)
    references categories (org_id, category_id)
);

-- One row per product. The flat rows disagreed on the price, so the catalog
-- keeps the highest price seen as the list price; the price actually charged
-- stays on each order line (migration 004).
insert into products (org_id, category_id, name, list_price)
select
  f.org_id,
  c.category_id,
  f.product_name,
  max(f.unit_price)
from staging.flat_sales_1nf f
join categories c on c.org_id = f.org_id and c.name = f.category
group by f.org_id, c.category_id, f.product_name;

select
  (select count(*) from staging.flat_sales_1nf) as flat_rows,
  (select count(*) from customers) as customers,
  (select count(*) from categories) as categories,
  (select count(*) from products) as products;

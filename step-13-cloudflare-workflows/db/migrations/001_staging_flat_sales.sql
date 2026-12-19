-- 001: The flat spreadsheet
--
-- This is the shape Stockroom's customer history arrives in: one row per order
-- line, with the customer's details and the product's details repeated on
-- every row. It is loaded into a `staging` schema, so the normalized design in
-- the later migrations can be compared with it side by side.
--
-- Everything here belongs to one demo company, `demo-company`. A signed-in
-- user's own company gets a copy through `npm run db:seed -- <org-id>`.

create schema if not exists staging;
create schema if not exists public;

-- The synthetic catalog and customer list the spreadsheet is generated from.
-- They are demo data, not part of the design, and the 1NF migration uses them
-- to clean up the split product cells.

create table if not exists staging.demo_customers (
  idx integer primary key,
  name text not null,
  email text not null,
  city text not null
);

insert into staging.demo_customers (idx, name, email, city)
values
  (1, 'Karachi Foods', 'orders@karachi-foods.example', 'Karachi'),
  (2, 'Lahore Traders', 'sales@lahore-traders.example', 'Lahore'),
  (3, 'Peshawar Supplies', 'hello@peshawar-supplies.example', 'Peshawar'),
  (4, 'Islamabad Mart', 'team@islamabad-mart.example', 'Islamabad'),
  (5, 'Quetta Wholesale', 'buy@quetta-wholesale.example', 'Quetta'),
  (6, 'Multan Grocers', 'info@multan-grocers.example', 'Multan'),
  (7, 'Faisalabad Depot', 'orders@faisalabad-depot.example', 'Faisalabad'),
  (8, 'Rawalpindi Retail', 'contact@rawalpindi-retail.example', 'Rawalpindi'),
  (9, 'Hyderabad House', 'sales@hyderabad-house.example', 'Hyderabad'),
  (10, 'Sialkot Stores', 'hello@sialkot-stores.example', 'Sialkot'),
  (11, 'Sukkur Traders', 'orders@sukkur-traders.example', 'Sukkur'),
  (12, 'Gujranwala Mart', 'team@gujranwala-mart.example', 'Gujranwala')
on conflict (idx) do nothing;

create table if not exists staging.demo_products (
  idx integer primary key,
  name text not null,
  category text not null,
  list_price numeric(10, 2) not null
);

insert into staging.demo_products (idx, name, category, list_price)
values
  (1, 'Rice 25kg', 'Grains', 4800.00),
  (2, 'Tea 1kg', 'Beverages', 950.00),
  (3, 'Cooking Oil 5L', 'Oils', 2200.00),
  (4, 'Sugar 10kg', 'Grains', 1150.00),
  (5, 'Flour 20kg', 'Grains', 1450.00),
  (6, 'Milk Powder 1kg', 'Dairy', 3200.00),
  (7, 'Coffee 500g', 'Beverages', 1800.00),
  (8, 'Butter 250g', 'Dairy', 900.00),
  (9, 'Olive Oil 1L', 'Oils', 2750.00),
  (10, 'Biscuits 12-pack', 'Bakery', 650.00)
on conflict (idx) do nothing;

-- The spreadsheet itself. One row per order line; the customer's name, email
-- and city and the product's name, category and price repeat on every row.

create table if not exists staging.flat_sales (
  row_id bigint generated always as identity primary key,
  org_id text not null,
  order_id text not null,
  ordered_at date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  category text not null,
  unit_price numeric(10, 2) not null,
  quantity integer not null check (quantity > 0)
);

insert into staging.flat_sales (
  org_id,
  order_id,
  ordered_at,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  unit_price,
  quantity
)
select
  'demo-company',
  'ORD-' || lpad(o::text, 5, '0'),
  date '2025-01-01' + ((o * 11 + ln * 3) % 365),
  c.name,
  c.email,
  -- Anomaly: customer 7 moved, but only some of their rows were updated, so
  -- the same email appears with two different cities.
  case
    when c.idx = 7 and ln = 1 then 'Lahore (old address)'
    else c.city
  end,
  p.name,
  p.category,
  -- Anomaly: the same product's price drifts between rows.
  p.list_price + case when o % 5 = 0 then 150 else 0 end,
  1 + ((o + ln) % 4)
from generate_series(1, 200) as o
cross join generate_series(1, 3) as ln
join staging.demo_customers c on c.idx = 1 + (o % 12)
join staging.demo_products p on p.idx = 1 + ((o + ln) % 10)
where not exists (select 1 from staging.flat_sales);

-- Anomaly: a few cells hold several products at once ("Rice 25kg, Tea 1kg"),
-- which breaks first normal form.
update staging.flat_sales
set product_name = product_name || ', ' || (
  select name from staging.demo_products where idx = 2
)
where row_id % 97 = 0
  and product_name not like '%,%';


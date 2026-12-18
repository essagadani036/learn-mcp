-- 002: First normal form (1NF)
--
-- Rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it: `staging.flat_sales.product_name` holds several products in
-- one cell for a few rows ("Rice 25kg, Tea 1kg"). A query that groups by
-- product name would count that cell as one product, and a query that sums
-- quantity would credit both products' units to the first one.
--
-- Fix: one row per product per order line, by splitting the cell. The other
-- columns stay as they were; this migration only makes the cells atomic.

drop table if exists staging.flat_sales_1nf;

create table staging.flat_sales_1nf (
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

insert into staging.flat_sales_1nf (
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
  f.org_id,
  f.order_id,
  f.ordered_at,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  trim(part.product),
  -- The split exposes data the original cell hid: the second product carried
  -- the first product's category and price. The demo catalog restores them.
  coalesce(p.category, f.category),
  coalesce(p.list_price, f.unit_price),
  f.quantity
from staging.flat_sales f
cross join lateral unnest(string_to_array(f.product_name, ',')) as part(product)
left join staging.demo_products p on p.name = trim(part.product);

-- One row in, several rows out: the repeating group is gone.
select
  (select count(*) from staging.flat_sales) as flat_rows,
  (select count(*) from staging.flat_sales_1nf) as rows_after_1nf;

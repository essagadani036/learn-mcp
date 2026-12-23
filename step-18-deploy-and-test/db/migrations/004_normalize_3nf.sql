-- 004: Third normal form (3NF)
--
-- Rule: no non-key column depends on another non-key column. Each fact is
-- stored once, in the table it describes.
--
-- What breaks it: if an order row also stored the customer's city, the city
-- would depend on customer_id, not on order_id. Two orders for one customer
-- could then disagree about the city (the anomaly the flat spreadsheet shows).
--
-- Fix: orders stores only the customer reference, and the city lives once in
-- customers.
--
-- One copy on purpose: order_items.unit_price is the price at the time of the
-- sale. It deliberately duplicates products.list_price, because a sale must
-- not change when the catalog price does. That is a 3NF exception made for a
-- reason, not an accident.

create table orders (
  org_id text not null,
  order_id text not null,
  customer_id bigint not null,
  ordered_at date not null,
  primary key (org_id, order_id),
  foreign key (org_id, customer_id)
    references customers (org_id, customer_id)
);

insert into orders (org_id, order_id, customer_id, ordered_at)
select
  f.org_id,
  f.order_id,
  c.customer_id,
  min(f.ordered_at)
from staging.flat_sales_1nf f
join customers c on c.org_id = f.org_id and c.email = f.customer_email
group by f.org_id, f.order_id, c.customer_id;

create table order_items (
  org_id text not null,
  order_id text not null,
  product_id bigint not null,
  quantity integer not null check (quantity > 0),
  -- The price charged, copied on purpose from the catalog at sale time.
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id)
    references orders (org_id, order_id) on delete cascade,
  foreign key (org_id, product_id)
    references products (org_id, product_id)
);

insert into order_items (org_id, order_id, product_id, quantity, unit_price)
select
  f.org_id,
  f.order_id,
  p.product_id,
  sum(f.quantity),
  (avg(f.unit_price))::numeric(10, 2)
from staging.flat_sales_1nf f
join products p on p.org_id = f.org_id and p.name = f.product_name
group by f.org_id, f.order_id, p.product_id;

-- Indexes on the referencing side of each foreign key, so lookups by parent do
-- not scan the whole table.
create index orders_customer_idx on orders (org_id, customer_id);
create index order_items_product_idx on order_items (org_id, product_id);

select
  (select count(*) from orders) as orders,
  (select count(*) from order_items) as order_items,
  (
    select count(distinct f.order_id)
    from staging.flat_sales_1nf f
  ) as flat_order_ids;

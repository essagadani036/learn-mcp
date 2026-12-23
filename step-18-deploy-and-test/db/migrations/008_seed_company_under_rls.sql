-- 008: Seeding under row-level security
--
-- With FORCE row-level security, the seed function can no longer read the
-- demo company's rows while it writes another company's. The policy allows one
-- company per transaction, so the function switches the setting as it works:
-- first to demo-company to copy the source rows into temporary tables, then to
-- the target company to insert them. set_config(..., true) is transaction
-- local, so nothing survives the call.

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

  -- 1. Read the demo company's data (the policy allows demo-company now).
  perform set_config('app.tenant_id', 'demo-company', true);

  drop table if exists seed_customers;
  create temp table seed_customers on commit drop as
    select name, email, city from customers where org_id = 'demo-company';

  drop table if exists seed_categories;
  create temp table seed_categories on commit drop as
    select name from categories where org_id = 'demo-company';

  drop table if exists seed_products;
  create temp table seed_products on commit drop as
    select p.name, c.name as category, p.list_price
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

  -- 2. Write them for the target company (the policy allows only it now).
  perform set_config('app.tenant_id', target_org, true);

  insert into customers (org_id, name, email, city)
  select target_org, name, email, city from seed_customers
  on conflict (org_id, email) do nothing;

  insert into categories (org_id, name)
  select target_org, name from seed_categories
  on conflict (org_id, name) do nothing;

  insert into products (org_id, category_id, name, list_price)
  select target_org, c.category_id, sp.name, sp.list_price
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

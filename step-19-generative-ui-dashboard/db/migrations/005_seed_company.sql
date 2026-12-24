-- 005: Seed a company
--
-- The migrations loaded one year of sales for the demo company. A signed-in
-- learner wants to see the same data in their own company, so this function
-- copies the demo company's rows into a target company.
--
-- It is a plain SQL function, called by `npm run db:seed -- <org-id>`. It is
-- idempotent: running it twice does not duplicate rows.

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

  -- Copy the messy spreadsheet too, so compare_designs can show the same
  -- anomalies for this company. Guarded, because flat_sales has no unique key
  -- to conflict on.
  if not exists (select 1 from staging.flat_sales where org_id = target_org) then
    insert into staging.flat_sales (
      org_id, order_id, ordered_at, customer_name, customer_email,
      customer_city, product_name, category, unit_price, quantity
    )
    select
      target_org, order_id, ordered_at, customer_name, customer_email,
      customer_city, product_name, category, unit_price, quantity
    from staging.flat_sales
    where org_id = 'demo-company';
  end if;

  insert into customers (org_id, name, email, city)
  select target_org, name, email, city
  from customers
  where org_id = 'demo-company'
  on conflict (org_id, email) do nothing;

  insert into categories (org_id, name)
  select target_org, name
  from categories
  where org_id = 'demo-company'
  on conflict (org_id, name) do nothing;

  insert into products (org_id, category_id, name, list_price)
  select target_org, tc.category_id, p.name, p.list_price
  from products p
  join categories sc on sc.org_id = p.org_id and sc.category_id = p.category_id
  join categories tc on tc.org_id = target_org and tc.name = sc.name
  where p.org_id = 'demo-company'
  on conflict (org_id, name) do nothing;

  insert into orders (org_id, order_id, customer_id, ordered_at)
  select target_org, o.order_id, tc.customer_id, o.ordered_at
  from orders o
  join customers sc on sc.org_id = o.org_id and sc.customer_id = o.customer_id
  join customers tc on tc.org_id = target_org and tc.email = sc.email
  where o.org_id = 'demo-company'
  on conflict (org_id, order_id) do nothing;

  insert into order_items (org_id, order_id, product_id, quantity, unit_price)
  select target_org, oi.order_id, tp.product_id, oi.quantity, oi.unit_price
  from order_items oi
  join products sp on sp.org_id = oi.org_id and sp.product_id = oi.product_id
  join products tp on tp.org_id = target_org and tp.name = sp.name
  where oi.org_id = 'demo-company'
  on conflict (org_id, order_id, product_id) do nothing;
end;
$$;

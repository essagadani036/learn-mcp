import type { Client } from "pg";

// Every query below is fixed SQL written and reviewed here. The model chooses a
// named question; it never supplies SQL. The only parameter is the caller's
// organization, bound as $1, so a question can never read another company's
// rows.

type Question = {
  description: string;
  sql: string;
};

export const BUSINESS_QUESTIONS = {
  monthly_revenue: {
    description: "Revenue for each month of the year.",
    sql: `select date_trunc('month', o.ordered_at)::date as month,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from orders o
join order_items oi using (org_id, order_id)
where o.org_id = $1
group by 1
order by 1`,
  },
  revenue_by_category: {
    description: "Revenue for each product category.",
    sql: `select c.name as category,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from order_items oi
join products p using (org_id, product_id)
join categories c using (org_id, category_id)
where oi.org_id = $1
group by c.name
order by 2 desc`,
  },
  top_products: {
    description: "The five products with the most revenue, in units and revenue.",
    sql: `select p.name as product,
       sum(oi.quantity)::int as units,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from order_items oi
join products p using (org_id, product_id)
where oi.org_id = $1
group by p.name
order by 3 desc
limit 5`,
  },
  best_customers: {
    description: "The five customers with the most revenue, with their order counts.",
    sql: `select cu.name as customer,
       count(distinct o.order_id)::int as orders,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from orders o
join customers cu using (org_id, customer_id)
join order_items oi using (org_id, order_id)
where o.org_id = $1
group by cu.name
order by 3 desc
limit 5`,
  },
  orders_by_city: {
    description: "Orders and revenue for each customer city.",
    sql: `select cu.city,
       count(distinct o.order_id)::int as orders,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from orders o
join customers cu using (org_id, customer_id)
join order_items oi using (org_id, order_id)
where o.org_id = $1
group by cu.city
order by 3 desc`,
  },
  average_order_value: {
    description: "The average value of an order.",
    sql: `select round(avg(order_total), 2) as average_order_value
from (
  select o.org_id, o.order_id, sum(oi.quantity * oi.unit_price) as order_total
  from orders o
  join order_items oi using (org_id, order_id)
  where o.org_id = $1
  group by 1, 2
) totals`,
  },
  repeat_customers: {
    description: "How many customers have more than one order.",
    sql: `select count(*)::int as repeat_customers
from (
  select o.org_id, o.customer_id
  from orders o
  where o.org_id = $1
  group by 1, 2
  having count(*) > 1
) repeating`,
  },
  price_drift: {
    description:
      "Products whose sale price differs from the catalog price, or varies between sales.",
    sql: `select p.name as product,
       p.list_price,
       min(oi.unit_price) as lowest_sale,
       max(oi.unit_price) as highest_sale,
       count(*)::int as lines
from order_items oi
join products p using (org_id, product_id)
where oi.org_id = $1
group by p.name, p.list_price
having min(oi.unit_price) <> max(oi.unit_price)
    or min(oi.unit_price) <> p.list_price
order by p.name`,
  },
  units_by_category: {
    description: "Units sold for each product category.",
    sql: `select c.name as category, sum(oi.quantity)::int as units
from order_items oi
join products p using (org_id, product_id)
join categories c using (org_id, category_id)
where oi.org_id = $1
group by c.name
order by 2 desc`,
  },
  busiest_day: {
    description: "The single day with the most revenue.",
    sql: `select o.ordered_at as day,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from orders o
join order_items oi using (org_id, order_id)
where o.org_id = $1
group by 1
order by 2 desc
limit 1`,
  },
} as const satisfies Record<string, Question>;

export type BusinessQuestion = keyof typeof BUSINESS_QUESTIONS;

export const BUSINESS_QUESTION_NAMES = Object.keys(
  BUSINESS_QUESTIONS,
) as [BusinessQuestion, ...BusinessQuestion[]];

// The same question asked of the flat spreadsheet and of the normalized
// tables, so compare_designs can line the answers up. Each row is [label,
// value]: the label matches rows across the two designs and the value is the
// number being compared.
export const DESIGN_COMPARISONS = {
  revenue_by_month: {
    description: "Revenue per month, flat table versus normalized tables.",
    flat: `select date_trunc('month', ordered_at)::date::text as month,
       sum(quantity * unit_price)::numeric(12, 2) as revenue
from staging.flat_sales
where org_id = $1
group by 1
order by 1`,
    normalized: `select date_trunc('month', o.ordered_at)::date::text as month,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from orders o
join order_items oi using (org_id, order_id)
where o.org_id = $1
group by 1
order by 1`,
  },
  revenue_by_product: {
    description: "Revenue per product, flat table versus normalized tables.",
    flat: `select product_name as product,
       sum(quantity * unit_price)::numeric(12, 2) as revenue
from staging.flat_sales
where org_id = $1
group by 1
order by 2 desc`,
    normalized: `select p.name as product,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from order_items oi
join products p using (org_id, product_id)
where oi.org_id = $1
group by p.name
order by 2 desc`,
  },
  revenue_by_city: {
    description: "Revenue per customer city, flat table versus normalized tables.",
    flat: `select customer_city as city,
       sum(quantity * unit_price)::numeric(12, 2) as revenue
from staging.flat_sales
where org_id = $1
group by 1
order by 2 desc`,
    normalized: `select cu.city,
       sum(oi.quantity * oi.unit_price)::numeric(12, 2) as revenue
from orders o
join customers cu using (org_id, customer_id)
join order_items oi using (org_id, order_id)
where o.org_id = $1
group by cu.city
order by 2 desc`,
  },
  order_count: {
    description: "Orders per customer email, flat table versus normalized tables.",
    flat: `select customer_email as customer,
       count(distinct order_id)::int as orders
from staging.flat_sales
where org_id = $1
group by 1
order by 1`,
    normalized: `select cu.email as customer,
       count(distinct o.order_id)::int as orders
from orders o
join customers cu using (org_id, customer_id)
where o.org_id = $1
group by 1
order by 1`,
  },
} as const;

export type DesignComparison = keyof typeof DESIGN_COMPARISONS;

export const DESIGN_COMPARISON_NAMES = Object.keys(
  DESIGN_COMPARISONS,
) as [DesignComparison, ...DesignComparison[]];

// Anomalies the flat design allows and the normalized design prevents.
export const ANOMALY_QUERIES = {
  customer_city_conflicts: `select customer_email,
       count(distinct customer_city)::int as cities,
       string_agg(distinct customer_city, ' | ' order by customer_city) as city_list
from staging.flat_sales
where org_id = $1
group by 1
having count(distinct customer_city) > 1
order by 1`,
  product_price_conflicts: `select product_name,
       count(distinct unit_price)::int as prices,
       min(unit_price) as lowest,
       max(unit_price) as highest
from staging.flat_sales
where org_id = $1
group by 1
having count(distinct unit_price) > 1
order by 1`,
  multi_valued_cells: `select count(*)::int as rows
from staging.flat_sales
where org_id = $1 and product_name like '%,%'`,
} as const;

export type Row = Record<string, unknown>;

/**
 * A compact description of the public schema: each table's columns and its
 * primary, unique and foreign keys. No sample rows, so the result stays small
 * as the schema grows.
 */
export type SchemaTable = {
  table: string;
  columns: Array<{ name: string; type: string; nullable: boolean }>;
  keys: Array<{
    name: string;
    type: "primary" | "unique" | "foreign";
    columns: string[];
    references?: string;
  }>;
};

export async function describeSchema(client: Client): Promise<SchemaTable[]> {
  const { rows: columnRows } = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    nullable: boolean;
  }>(`
    select c.relname as table_name,
           a.attname as column_name,
           format_type(a.atttypid, a.atttypmod) as data_type,
           not a.attnotnull as nullable
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid
    where n.nspname = 'public'
      and c.relkind = 'r'
      and a.attnum > 0
      and not a.attisdropped
    order by c.relname, a.attnum
  `);

  const { rows: keyRows } = await client.query<{
    table_name: string;
    constraint_name: string;
    constraint_type: string;
    columns: string[];
    references: string | null;
  }>(`
    select con.conrelid::regclass::text as table_name,
           con.conname as constraint_name,
           con.contype as constraint_type,
           array(
             select att.attname
             from unnest(con.conkey) with ordinality as k(attnum, ord)
             join pg_attribute att
               on att.attrelid = con.conrelid and att.attnum = k.attnum
             order by k.ord
           )::text[] as columns,
           case when con.confrelid <> 0
                then con.confrelid::regclass::text end as references
    from pg_constraint con
    join pg_namespace n on n.oid = con.connamespace
    where n.nspname = 'public'
      and con.contype in ('p', 'u', 'f')
    order by con.conrelid::regclass::text, con.contype, con.conname
  `);

  const tables = new Map<string, SchemaTable>();
  for (const row of columnRows) {
    const table = tables.get(row.table_name) ?? {
      table: row.table_name,
      columns: [],
      keys: [],
    };
    table.columns.push({
      name: row.column_name,
      type: row.data_type,
      nullable: row.nullable,
    });
    tables.set(row.table_name, table);
  }

  for (const row of keyRows) {
    const table = tables.get(row.table_name);
    if (!table) continue;
    const type =
      row.constraint_type === "p"
        ? "primary"
        : row.constraint_type === "u"
          ? "unique"
          : "foreign";
    table.keys.push({
      name: row.constraint_name,
      type,
      columns: row.columns,
      ...(row.references ? { references: row.references } : {}),
    });
  }

  return [...tables.values()];
}

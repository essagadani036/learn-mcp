# Manual dashboard eval results

The automated run (`npm run eval:dashboard`, results in
`results-dashboard.md`) checks which tool and arguments the model picks, and
that the tool is linked to the right widget. It cannot check how the screen is
rendered in the real clients. Fill this table in by hand, in claude.ai or
Claude Desktop and in ChatGPT (custom MCP server), with the staging server
connected.

These are the same 20 prompts as `dashboard-intents.json`.

How to run one prompt by hand:

1. Start a new chat with the server connected.
2. Paste the prompt, exactly as it is in `dashboard-intents.json`.
3. Mark **tool** as pass when the model calls the expected tool, and **widget**
   as pass when the expected widget appears with live data (or `–` when the
   expected widget is none).
4. Write a short note when something fails, and fix the tool or block
   descriptions before the next run.

Record the date and the model or client version:

- Date:
- claude.ai or Claude Desktop version:
- ChatGPT client:

## claude.ai or Claude Desktop

| ID | Prompt | Expected tool | Expected widget | Tool | Widget | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| db-01 | How did we do last quarter? Put it all on one screen. | show_dashboard | Dashboard: KPI, chart, table | | | |
| db-02 | Show me last quarter's sales forecast. | show_dashboard | Dashboard: KPI | | | |
| db-03 | Where do our sales stand this year? Just the headline numbers. | show_dashboard | Dashboard: KPI | | | |
| db-04 | Which products sell best? Show me the chart. | get_sales_summary | Sales chart | | | |
| db-05 | Who are our top customers? | get_sales_summary | Sales chart | | | |
| db-06 | Show me the 10 newest orders. | list_orders | Orders table | | | |
| db-07 | What orders did Karachi Foods place last month? | list_orders | Orders table | | | |
| db-08 | Is there anything pending in imports, and what is in my draft order? | show_dashboard | Dashboard: imports, draft | | | |
| db-09 | Where is my year-end report? Its run id is run-123. | get_report_status | Task status | | | |
| db-10 | Give me the full monthly review for March 2025. | show_dashboard | Dashboard: KPI, chart, table | | | |
| db-11 | I need to record an order but I do not have the customer or product details yet. | open_order_form | Order form | | | |
| db-12 | Which product would work for deep frying? | find_products | – | | | |
| db-13 | What is our return policy for opened goods? | search_sales_policy | – | | | |
| db-14 | Show the recent activity on the company. | show_dashboard | Dashboard: events | | | |
| db-15 | How many orders and units did we sell in 2025? | show_dashboard | Dashboard: KPI | | | |
| db-16 | What tables does the sales database have? | describe_schema | – | | | |
| db-17 | Compare the original spreadsheet with our normalized tables for revenue per month. | compare_designs | – | | | |
| db-18 | Which months were weakest, and which customers should I follow up with? One screen, please. | show_dashboard | Dashboard: chart, table | | | |
| db-19 | Search our policy documents for anything about credit terms. | search_sales_policy | – | | | |
| db-20 | Open a dashboard for last quarter with the KPIs and a table of top products. | show_dashboard | Dashboard: KPI, table | | | |

## ChatGPT (custom MCP server)

| ID | Prompt | Expected tool | Expected widget | Tool | Widget | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| db-01 | How did we do last quarter? Put it all on one screen. | show_dashboard | Dashboard: KPI, chart, table | | | |
| db-02 | Show me last quarter's sales forecast. | show_dashboard | Dashboard: KPI | | | |
| db-03 | Where do our sales stand this year? Just the headline numbers. | show_dashboard | Dashboard: KPI | | | |
| db-04 | Which products sell best? Show me the chart. | get_sales_summary | Sales chart | | | |
| db-05 | Who are our top customers? | get_sales_summary | Sales chart | | | |
| db-06 | Show me the 10 newest orders. | list_orders | Orders table | | | |
| db-07 | What orders did Karachi Foods place last month? | list_orders | Orders table | | | |
| db-08 | Is there anything pending in imports, and what is in my draft order? | show_dashboard | Dashboard: imports, draft | | | |
| db-09 | Where is my year-end report? Its run id is run-123. | get_report_status | Task status | | | |
| db-10 | Give me the full monthly review for March 2025. | show_dashboard | Dashboard: KPI, chart, table | | | |
| db-11 | I need to record an order but I do not have the customer or product details yet. | open_order_form | Order form | | | |
| db-12 | Which product would work for deep frying? | find_products | – | | | |
| db-13 | What is our return policy for opened goods? | search_sales_policy | – | | | |
| db-14 | Show the recent activity on the company. | show_dashboard | Dashboard: events | | | |
| db-15 | How many orders and units did we sell in 2025? | show_dashboard | Dashboard: KPI | | | |
| db-16 | What tables does the sales database have? | describe_schema | – | | | |
| db-17 | Compare the original spreadsheet with our normalized tables for revenue per month. | compare_designs | – | | | |
| db-18 | Which months were weakest, and which customers should I follow up with? One screen, please. | show_dashboard | Dashboard: chart, table | | | |
| db-19 | Search our policy documents for anything about credit terms. | search_sales_policy | – | | | |
| db-20 | Open a dashboard for last quarter with the KPIs and a table of top products. | show_dashboard | Dashboard: KPI, table | | | |

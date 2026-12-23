# Manual eval results

The automated run (`npm run evals`, results in `results-automated.md`) cannot
check two things: which **widget** the host shows, and how the prompts behave in
the **real clients**. Fill this table in by hand, in claude.ai or Claude Desktop
and in ChatGPT (custom MCP server), with the staging server connected.

How to run one prompt by hand:

1. Start a new chat with the server connected.
2. Paste the prompt, exactly as it is in `tool-choice.json`.
3. Mark **tool** as pass when the model calls the expected tool with the
   expected arguments, and **widget** as pass when the expected widget appears
   (or `–` when the tool has no widget).
4. Write a short note when something fails, and fix the tool's description
   before the next run.

Record the date and the model or client version:

- Date:
- claude.ai or Claude Desktop version:
- ChatGPT client:

## claude.ai or Claude Desktop

| ID | Prompt | Expected tool | Expected widget | Tool | Widget | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| sm-01 | Show me the last 10 orders. | list_orders | orders-table | | | |
| sm-02 | How did we do in March 2025? Break the revenue down by month. | get_sales_summary | sales-chart | | | |
| sm-03 | Which products made us the most money this year? | get_sales_summary | sales-chart | | | |
| sm-04 | Who are our top customers? | get_sales_summary | sales-chart | | | |
| st-01 | List the orders for Karachi Foods. | list_orders | orders-table | | | |
| st-02 | What tables does the sales database have? | describe_schema | – | | | |
| sm-05 | What is our revenue for each month of the year? | answer_business_question | – | | | |
| sm-06 | Which single day brought in the most revenue? | answer_business_question | – | | | |
| sm-07 | Does the normalized design give the same monthly revenue as the flat spreadsheet? | compare_designs | – | | | |
| st-03 | What discount can a repeat customer get when they order 50 units of one product? | search_sales_policy | – | | | |
| st-04 | Do we have any cooking oil in the catalog? | find_products | – | | | |
| st-05 | Who works in my company? | list_company_members | – | | | |
| sm-08 | What currency and fiscal year are we set up with? | get_company_settings | – | | | |
| st-06 | Is import imp_123 finished yet? | get_import_status | – | | | |
| sm-09 | What is the status of sales report run_abc? | get_report_status | task-status | | | |
| sm-10 | What events happened in our company recently? | list_recent_events | – | | | |
| st-07 | What is in my draft order right now? | view_draft | – | | | |
| st-08 | Open the order form for me. | open_order_form | order-form | | | |
| st-09 | Create an order for ali@karachi-foods.example with 3 units of Basmati Rice. | create_order | order-form | | | |
| sm-11 | Start the year-end sales report for 2025. | start_sales_report | – | | | |
| sm-12 | Approve the sales report run_abc. | approve_report | task-status | | | |
| st-10 | Import these orders from a CSV. | bulk_import_orders | – | | | |
| st-11 | Add 2 units of Sunflower Oil to my draft order. | add_to_draft | – | | | |
| st-12 | Submit my draft order. | submit_draft | – | | | |
| st-13 | Clear my draft order. | clear_draft | – | | | |
| sm-13 | Invite sara@example.com to the company as an admin. | invite_member | – | | | |
| sm-14 | Remove ali@karachi-foods.example from the company. | remove_member | – | | | |
| sm-15 | Set our currency to USD and make the fiscal year start in July. | update_company_settings | – | | | |
| sm-16 | Update our sales target to "PKR 5,000,000 per month". | update_company_playbook | – | | | |
| sm-17 | Add a policy document called returns.md. | add_policy_document | – | | | |

## ChatGPT (custom MCP server)

| ID | Prompt | Expected tool | Expected widget | Tool | Widget | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| sm-01 | Show me the last 10 orders. | list_orders | orders-table | | | |
| sm-02 | How did we do in March 2025? Break the revenue down by month. | get_sales_summary | sales-chart | | | |
| sm-03 | Which products made us the most money this year? | get_sales_summary | sales-chart | | | |
| sm-04 | Who are our top customers? | get_sales_summary | sales-chart | | | |
| st-01 | List the orders for Karachi Foods. | list_orders | orders-table | | | |
| st-02 | What tables does the sales database have? | describe_schema | – | | | |
| sm-05 | What is our revenue for each month of the year? | answer_business_question | – | | | |
| sm-06 | Which single day brought in the most revenue? | answer_business_question | – | | | |
| sm-07 | Does the normalized design give the same monthly revenue as the flat spreadsheet? | compare_designs | – | | | |
| st-03 | What discount can a repeat customer get when they order 50 units of one product? | search_sales_policy | – | | | |
| st-04 | Do we have any cooking oil in the catalog? | find_products | – | | | |
| st-05 | Who works in my company? | list_company_members | – | | | |
| sm-08 | What currency and fiscal year are we set up with? | get_company_settings | – | | | |
| st-06 | Is import imp_123 finished yet? | get_import_status | – | | | |
| sm-09 | What is the status of sales report run_abc? | get_report_status | task-status | | | |
| sm-10 | What events happened in our company recently? | list_recent_events | – | | | |
| st-07 | What is in my draft order right now? | view_draft | – | | | |
| st-08 | Open the order form for me. | open_order_form | order-form | | | |
| st-09 | Create an order for ali@karachi-foods.example with 3 units of Basmati Rice. | create_order | order-form | | | |
| sm-11 | Start the year-end sales report for 2025. | start_sales_report | – | | | |
| sm-12 | Approve the sales report run_abc. | approve_report | task-status | | | |
| st-10 | Import these orders from a CSV. | bulk_import_orders | – | | | |
| st-11 | Add 2 units of Sunflower Oil to my draft order. | add_to_draft | – | | | |
| st-12 | Submit my draft order. | submit_draft | – | | | |
| st-13 | Clear my draft order. | clear_draft | – | | | |
| sm-13 | Invite sara@example.com to the company as an admin. | invite_member | – | | | |
| sm-14 | Remove ali@karachi-foods.example from the company. | remove_member | – | | | |
| sm-15 | Set our currency to USD and make the fiscal year start in July. | update_company_settings | – | | | |
| sm-16 | Update our sales target to "PKR 5,000,000 per month". | update_company_playbook | – | | | |
| sm-17 | Add a policy document called returns.md. | add_policy_document | – | | | |

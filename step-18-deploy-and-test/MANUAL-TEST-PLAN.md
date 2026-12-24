# Cross-client test plan

The same server behaves differently in different hosts. Claude and ChatGPT use
different parts of the MCP and MCP Apps specs, render widgets differently (or
not at all), and choose tools differently. So "it works in Claude" is not a
release. Run this plan against **staging** before every production release, in
all three clients, and record the result.

Tool names and prompts below come from this step's 28 tools, two skills and
four widgets. If a tool is added, renamed or removed, update this plan in the
same change.

## How to record a result

| Mark | Meaning |
| --- | --- |
| ✅ | Pass: the tool ran and the result (and widget, where the client supports it) looked right |
| ⚠️ | Works, but differently: describe how in the notes (for example, no widget but the data is there) |
| ❌ | Fail: the tool errored, was not offered, or returned wrong data |
| n/a | The client does not support this capability (record it, don't mark it a pass) |

A ❌ in any client blocks the release. A ⚠️ needs a note saying whether it is
expected for that client.

## Setup once per client

Use a **staging** account with a small, known data set, and sign in as a user
who belongs to one company.

- **claude.ai:** Settings → Connectors → Add custom connector, URL
  `https://<staging-url>/mcp`. Complete the OAuth sign-in and consent pages.
- **Claude Desktop:** the same connector flow in Settings → Connectors (or
  through the Code tab's MCP config as a fallback). Restart the app after the
  server's tool list changes, so it fetches the new list.
- **ChatGPT:** Settings → Connectors (Plugins / developer mode) → Add custom
  connector, the same `/mcp` URL. Complete the OAuth flow.

Then start a fresh chat in each client and run the checks below in order.

## 1. Connection and auth

| Check | How | Expect | Claude | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| Server is listed | Open the connector settings | The staging server is connected | | | |
| Tools are listed | Ask "what can you do?" | Tools from this server appear, none missing | | | |
| Sign-in | Disconnect and reconnect | The OAuth flow completes and returns to the client | | | |
| Wrong token / audience | Connect a client to the production URL with a staging token | A clear sign-in error, never data | | | |

## 2. Read tools (safe to repeat)

| Tool | Ask | Expect | Claude | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `describe_schema` | "Describe my sales database schema." | Tables and columns, no tenant ID exposed as an input | | | |
| `answer_business_question` | "Which product sold best last month?" | An answer with numbers that match staging | | | |
| `compare_designs` | "Compare my current schema design with a normalized one." | A comparison, no writes | | | |
| `list_orders` | "Show me last month's orders." | Rows, a summary and the Orders table widget | | | |
| `get_sales_summary` | "How did sales go this year, by month?" | A bar chart of at most 20 groups | | | |
| `find_products` | "Which products are under \$10?" | Product rows from staging | | | |
| `search_sales_policy` | "What is our policy on discounts?" | Cited passages, or an honest "I couldn't find it" | | | |
| `list_my_companies` | "Which companies am I in?" | Only the companies this user belongs to | | | |
| `list_company_members` | "Who else is on my team?" | Members of this company only | | | |
| `get_company_settings` | "What are our company settings?" | This company's settings | | | |
| `list_recent_events` | "What events happened recently?" | This company's events only | | | |
| `list_my_event_inbox` | "Do I have any event notifications?" | This user's inbox only | | | |
| `get_import_status` | "What is the status of my last import?" | The last import's progress | | | |
| `get_report_status` | "How is my sales report going?" | The report's status and the status widget | | | |

## 3. Write tools (use a throwaway record, then clean up)

| Tool | Ask | Expect | Claude | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `open_order_form` | "Open a blank order form." | The order form widget, no write yet | | | |
| `add_to_draft` | "Add 2 widgets to my draft order." | The draft is updated in the order form | | | |
| `view_draft` | "Show my draft." | The current draft | | | |
| `clear_draft` | "Clear my draft." | The draft is emptied | | | |
| `submit_draft` | "Submit my draft." | One order is created, with a confirmation | | | |
| `create_order` | "Create an order for 1 widget for Acme." | One order is created, with a confirmation | | | |
| `update_company_settings` | "Set our currency to USD." | A confirmation and the new setting | | | |
| `update_company_playbook` | "Add 'always greet the customer' to our playbook." | A confirmation and the new playbook | | | |
| `invite_member` | "Invite test@example.com as a member." | An invitation, no error | | | |
| `remove_member` | "Remove test@example.com." | A confirmation, then removal | | | |
| `add_policy_document` | "Add this short policy: returns within 30 days." | The document is stored and searchable | | | |
| `bulk_import_orders` | Paste a 3-row CSV. | An import ID, then `get_import_status` finishes it | | | |
| `start_sales_report` | "Start my sales report for this year." | A report ID and a running status | | | |
| `approve_report` | "Approve the report." | A confirmation, then the report is approved | | | |

Two things to watch on the write tools:

- **A destructive action asks first.** `submit_draft`, `create_order`,
  `remove_member` and `approve_report` should show a confirmation (an
  elicitation form, or the two-call fallback in a client without elicitation)
  before anything changes. If a client never shows it, record that and say
  which fallback ran.
- **Clean up** the order, invitation, policy document and settings change you
  made in staging.

## 4. Skills

| Check | Ask | Expect | Claude | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| Shared skill | "Do a monthly sales review." | The server lists `monthly-sales-review` and the model follows it | | | |
| Shared skill content | "What does the monthly sales review skill say?" | The skill's content, the same for every company | | | |
| Company playbook skill | "What does our company playbook skill say?" | The server lists `company-playbook` and its content has this company's sales target, terms and sign-off steps, not another company's | | | |

## 5. Widgets

Each widget must render, show the tool's data, and respond to a click where it
has one. A client that does not support MCP Apps may show only the text result:
record that as n/a, not a pass.

| Widget | Shown by | Check | Claude | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| Orders table | `list_orders` | Rows match the result, paging works | | | |
| Sales chart | `get_sales_summary` | Bars match the numbers | | | |
| Order form | `open_order_form`, `create_order` | Fields are editable, submit works | | | |
| Task status | `get_report_status` | Status updates as the report runs | | | |

## 6. Failure paths

| Check | How | Expect | Claude | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| Bad input | "Create an order with no items." | A clear, recoverable error, not a crash | | | |
| Permission denied | Sign in as a viewer and try `create_order` | A scope error that explains what is missing | | | |
| Company boundary | Sign in as a user of another company | Never sees the first company's data | | | |
| Dead-letter | Send a malformed import row and wait for retries | The row is recorded as failed, the rest import | | | |

## Sign-off

| Field | Value |
| --- | --- |
| Date | |
| Server version (from `wrangler versions list`) | |
| Staging URL | |
| Tester | |
| Claude (claude.ai) | pass / fail |
| Claude Desktop | pass / fail |
| ChatGPT | pass / fail |
| Notes (every ⚠️ and ❌, with its tool) | |

Compare this table with the previous release's: a tool that used to pass in a
client and now fails is a regression, even if the code tests still pass.

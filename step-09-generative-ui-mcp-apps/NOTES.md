# Step 09 notes: Generative UI with MCP Apps

Live server: https://learn-mcp-step-09.iamhaider072.workers.dev/mcp
Route: [Semester edition / On my own / FDE Hackathon: keep one]
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- **Three React widgets**, each bundled by Vite into one self-contained HTML file (`npm run build:widgets`, run before `dev`, `test` and `deploy`) and served as a `ui://` resource with the MCP Apps MIME type:
  - **Orders table** (`ui://stockroom/orders-table.v1.html`), linked to `list_orders`: one page of orders with Next and Previous.
  - **Sales chart** (`ui://stockroom/sales-chart.v1.html`), linked to `get_sales_summary`: totals cards, then a hand-drawn SVG chart (a line by month, bars by product or customer), with a hidden table for screen readers.
  - **Order form** (`ui://stockroom/order-form.v1.html`), linked to a new read-only `start_order` tool: the user picks a customer and products and presses Create order.
- **Standard MCP Apps APIs only** (`@modelcontextprotocol/ext-apps`), nothing Claude- or ChatGPT-specific, so the same widgets run in both.
- **Tool callbacks through the host.** The table's Next and Previous call `list_orders`, and the form calls `create_order`, with `app.callServerTool`. The widget can't reach the server itself: the call goes to the host, which sends an ordinary `tools/call` to `/mcp` signed in as the user. The server takes the company from the token and runs all of `create_order`'s checks, so a widget can only do what the user could ask the model to do. After an order, the form tells the model quietly with `app.updateModelContext`.
- **Theming.** The widgets use the host's CSS variables (`useHostStyles`), with our own light and dark fallback colours.
- **Descriptions that pick the widget.** Each tool says what the user will see (ORDERS TABLE, SALES CHART or ORDER FORM), when to use it, and which tool to use for the other two kinds of request. `answer_business_question` now covers only what the chart and table don't.

To run it: `npm install`, then `npm run dev` (builds the widgets, then starts the Worker locally), `npm test`, `npm run typecheck`, and `npm run deploy`. To seed a company's demo data: `npm run db:seed -- <company-id>`, and for search by meaning, `npm run embed -- <company-id> company-a`.

## Resources

Every resource belongs to step 09 alone, so earlier steps stay live for grading.

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-09` |
| D1 (sign-in data) | `learn-mcp-step-09-auth` |
| KV (company settings cache) | the step 09 namespace in `cloudflare.config.ts` |
| Neon branches | `step-09` (deployed) and `step-09-dev` (local) in the `stockroom` project, plus their `stockroom-enterprise` branches for the dedicated company |
| Hyperdrive | `HYPERDRIVE` (shared) and `HYPERDRIVE_DEDICATED_1`, query caching off |

The deployed company "Muhammad Haider's company" has the demo data (184 orders, 13 products, 13 customers) and the company-a policies (3 documents, 16 passages) loaded with bge-m3. "Haider Sultan's company" is left empty on purpose.

## My decisions

- **A hand-drawn SVG chart, no chart library:** smaller widgets, and it follows the host's theme through CSS variables.
- **A new read-only `start_order` tool for the form:** opening the form records nothing. Only the user's Create order button calls `create_order`, which keeps all its checks. `create_order` itself has no widget.
- **The built widget HTML (`widgets/dist`) is git-ignored:** it is rebuilt before `dev`, `test` and `deploy`, so it can never be out of date in a commit.
- **`compatibilityDate` is 2026-12-06,** not the day the step was created (2026-12-17): the Workers runtime the tests use accepts dates only up to 2026-12-06.
- **A button, not a form submit, in the order form:** found in local testing (see Tests).
- **Neon branch cleanup:** the free plan allows 10 branches per project, and the tests need one free for their throwaway branch. I deleted `step-06-dev`, `step-08-dev` and a leftover test branch. `step-07-dev` was kept because Neon won't delete a branch that has a child.
- **First deploy with a secrets file:** a new Worker can't have `BETTER_AUTH_SECRET` set before it exists, so the first deploy used `cf deploy --secrets-file`, with a file I generated and then deleted.

## Tests

204 of 204 tests pass, and the typecheck passes. New in this step, in `test/widgets.test.ts`:
- each widget is listed and served as self-contained HTML
- each tool is linked to its widget, `start_order` is read-only, and `create_order` has no widget
- `start_order` returns small lists and records nothing
- the form's flow creates an order
- each description names its widget and points to the other tools

`start_order` joined the cross-tenant suite.

Before deploying, I checked the widgets in a local test host built on the standard MCP Apps host bridge. This found two bugs:
- The form used a normal HTML form submit, which a sandboxed iframe without `allow-forms` blocks, so the button did nothing. It's now a plain button.
- The line chart cut off its first and last month labels.

## Tested in Claude and ChatGPT (20 Dec 2026)

Claude is signed in as Muhammad Haider's company (seeded with 184 orders). ChatGPT is signed in as Haider Sultan's company (no data).

| Prompt | Claude | ChatGPT |
| --- | --- | --- |
| "Show me my most recent orders" | Orders table with data (`claude.png`) | Orders table: "No orders match" (`chatgpt.png`) |
| "Chart my revenue by month" | Totals and line chart (`claude2.png`) | |
| "Who are my top 5 customers by revenue?" | Totals and bar chart of 5 customers (`claude3.png`) | Sales chart: all zeros, "No sales in this period" (`chatgpt2.png`) |
| Create an order in the form, then "what did I just order?" | SO-0185 created; the model listed it (`claude4.png`) | |
| Orders with the dates reversed | The model swapped the dates before calling the tool | |

### Differences between clients

- **Where the widget shows:** Claude shows widgets inline in the chat. ChatGPT opened the sales chart in a side panel next to the chat.
- **Theme:** Claude passes its own colours, so the chart uses Claude's grey instead of our blue fallback. In ChatGPT the widgets use our colours.
- **Reversed dates:** the model fixed them itself, so the server's "dates are swapped" error never appeared. The server still refuses them if they reach it.
- **After an order:** in Claude, the model knew an order had just been made, and it still called `list_orders` to check it. It said it couldn't see which product or quantity was picked, because the form's message to the model gives only the order number, customer and total.

## Tenant isolation

The widgets show only the signed-in company's data, because every tool they call, including the table's paging and the form's `create_order`, goes back through `/mcp` with the user's own token, and the server takes the company from that token. No tool takes a company ID. Live: Haider Sultan's company sees 0 orders, 0 customers and an empty chart, while Muhammad Haider's company sees 184 orders. In the tests, the cross-tenant suite has company A try `start_order` with company B's customer name, email and product, and A never gets them.

## Practice

Practice: [your answers, from the practice-questions skill]

## Reflection

- What I learned: I learned about this new type of software UI inside Claude and ChatGPT, and I learned how to create tools that return UIs.
- What was hard, and how I got past it: It was generally an easy step.
- What I will learn next on my own: How the widget iframe talks to the host (postMessage and the MCP Apps spec).

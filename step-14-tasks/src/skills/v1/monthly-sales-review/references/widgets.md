# Which tool and widget for which question

| The review needs | Tool | Arguments | Shown as |
| --- | --- | --- | --- |
| The month against the five before it | `get_sales_summary` | `group_by: "month"`, `from`, `to`, `limit: 6` | Sales chart (trend line) |
| Top products in the month | `get_sales_summary` | `group_by: "product"`, the month's `from`/`to`, `limit: 5` | Sales chart (bars) |
| Top customers in the month | `get_sales_summary` | `group_by: "customer"`, the month's `from`/`to`, `limit: 5` | Sales chart (bars) |
| Orders at or above the sales threshold | `answer_business_question` | `question: "largest_orders"`, the month's `from`/`to`, `limit: 10` | Text table |
| The orders behind a point | `list_orders` | the month's `from`/`to`, `limit: 20`, optional `customer` or `product` | Orders table |
| Revenue by category or city, repeat customers | `answer_business_question` | `revenue_by_category`, `revenue_by_city` or `repeat_customers`, the month's dates | Text table |
| Recording an order | not part of a review (`start_order` opens the form) | | |

- Trends and rankings go in the chart; individual orders go in the table;
  the questions neither covers go to `answer_business_question`.
- `list_orders` has no amount filter: find large orders with `largest_orders`
  and compare each total with the `sales_threshold`.
- The chart and the table show every row, so the reply gives the takeaway,
  not the numbers again.
- Hosts without MCP Apps show the same results as text; nothing is lost.

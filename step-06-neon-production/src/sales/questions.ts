// The ten business questions the model may ask, each one fixed SQL that we
// wrote and reviewed. The model only picks a name from this list and, at
// most, a date range and a row limit. It never writes or changes SQL, so it
// can't read another company's rows, drop a table or run a slow query.
//
// Every query takes the same four parameters, always bound by pg (never glued
// into the string):
//   $1 org_id  the caller's company, from the verified token, never from input
//   $2 from    first day to include, or null for no lower bound
//   $3 to      last day to include, or null for no upper bound
//   $4 limit   the most rows to return, plus one to detect "there's more"
// Each query starts from the same `lines` CTE: this company's order lines in
// the date range. Joins to customers and products carry org_id too, so no
// row of another company can ever join in.

const LINES = `
  WITH lines AS (
    SELECT o.org_id, o.order_id, o.order_no, o.order_date, o.customer_id,
           oi.product_id, oi.quantity, oi.unit_price, oi.quantity * oi.unit_price AS amount
      FROM orders o
      JOIN order_items oi USING (org_id, order_id)
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
  )`;

export interface Question {
  title: string;
  // One line for the model: what the answer contains.
  answers: string;
  sql: string;
}

export const QUESTIONS = {
  sales_summary: {
    title: "Sales summary",
    answers: "total revenue, orders, customers who ordered, units sold and average order value",
    sql: `${LINES}
      SELECT round(coalesce(sum(amount), 0), 2)::float8                          AS revenue,
             count(DISTINCT order_id)::int                                        AS orders,
             count(DISTINCT customer_id)::int                                     AS customers,
             coalesce(sum(quantity), 0)::int                                      AS units,
             round(coalesce(sum(amount) / nullif(count(DISTINCT order_id), 0), 0), 2)::float8 AS average_order_value
        FROM lines
       LIMIT $4 -- always one row; LIMIT is here so every query takes the same 4 parameters
      `,
  },
  monthly_revenue: {
    title: "Revenue by month",
    answers: "revenue and number of orders for each month, oldest first",
    sql: `${LINES}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int                       AS orders,
             round(sum(amount), 2)::float8                       AS revenue
        FROM lines
       GROUP BY 1
       ORDER BY 1
       LIMIT $4`,
  },
  top_products: {
    title: "Top products by revenue",
    answers: "products ranked by revenue, with category and units sold",
    sql: `${LINES}
      SELECT p.name AS product, c.name AS category,
             sum(l.quantity)::int            AS units,
             round(sum(l.amount), 2)::float8 AS revenue
        FROM lines l
        JOIN products p   ON p.org_id = l.org_id AND p.product_id = l.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       GROUP BY p.name, c.name
       ORDER BY revenue DESC, product
       LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    answers: "customers ranked by how much they spent, with city and number of orders",
    sql: `${LINES}
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT l.order_id)::int AS orders,
             round(sum(l.amount), 2)::float8 AS revenue
        FROM lines l
        JOIN customers cu ON cu.org_id = l.org_id AND cu.customer_id = l.customer_id
       GROUP BY cu.name, cu.city
       ORDER BY revenue DESC, customer
       LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    answers: "revenue and units for each product category, largest first",
    sql: `${LINES}
      SELECT c.name AS category,
             sum(l.quantity)::int            AS units,
             round(sum(l.amount), 2)::float8 AS revenue
        FROM lines l
        JOIN products p   ON p.org_id = l.org_id AND p.product_id = l.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       GROUP BY c.name
       ORDER BY revenue DESC, category
       LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    answers: "revenue, customers and orders for each city the customers are in",
    sql: `${LINES}
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT l.order_id)::int     AS orders,
             round(sum(l.amount), 2)::float8     AS revenue
        FROM lines l
        JOIN customers cu ON cu.org_id = l.org_id AND cu.customer_id = l.customer_id
       GROUP BY cu.city
       ORDER BY revenue DESC, city
       LIMIT $4`,
  },
  repeat_customers: {
    title: "Repeat customers",
    answers: "customers with two or more orders, with their order count and last order date",
    sql: `${LINES}
      SELECT cu.name AS customer,
             count(DISTINCT l.order_id)::int   AS orders,
             to_char(max(l.order_date), 'YYYY-MM-DD') AS last_order
        FROM lines l
        JOIN customers cu ON cu.org_id = l.org_id AND cu.customer_id = l.customer_id
       GROUP BY cu.name
      HAVING count(DISTINCT l.order_id) >= 2
       ORDER BY orders DESC, customer
       LIMIT $4`,
  },
  largest_orders: {
    title: "Largest orders",
    answers: "the biggest orders by value, with date, customer and number of products",
    sql: `${LINES}
      SELECT l.order_no, to_char(l.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer,
             count(*)::int                   AS products,
             round(sum(l.amount), 2)::float8 AS total
        FROM lines l
        JOIN customers cu ON cu.org_id = l.org_id AND cu.customer_id = l.customer_id
       GROUP BY l.order_no, l.order_date, cu.name
       ORDER BY total DESC, order_no
       LIMIT $4`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    answers: "products whose price paid changed over time, with today's list price and the lowest and highest price paid",
    sql: `${LINES}
      SELECT p.name AS product,
             p.list_price::float8            AS list_price,
             min(l.unit_price)::float8       AS lowest_paid,
             max(l.unit_price)::float8       AS highest_paid,
             count(*)::int                   AS order_lines
        FROM lines l
        JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
       GROUP BY p.name, p.list_price
      HAVING count(DISTINCT l.unit_price) > 1
       ORDER BY product
       LIMIT $4`,
  },
  customers_without_orders: {
    title: "Customers with no orders in the period",
    answers: "customers who placed no order between the dates (with no dates: customers who never ordered), and their last order date if any",
    sql: `${LINES}
      SELECT cu.name AS customer, cu.city,
             (SELECT to_char(max(o.order_date), 'YYYY-MM-DD')
                FROM orders o
               WHERE o.org_id = cu.org_id AND o.customer_id = cu.customer_id) AS last_order_ever
        FROM customers cu
       WHERE cu.org_id = $1
         AND NOT EXISTS (SELECT 1 FROM lines l WHERE l.customer_id = cu.customer_id)
       ORDER BY customer
       LIMIT $4`,
  },
} as const satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

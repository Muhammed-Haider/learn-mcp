// The SQL behind list_orders and create_order. Like src/sales/questions.ts,
// every statement is fixed text we wrote; the model only fills in bound
// parameters ($1, $2, ...), never SQL. $1 is always the caller's company,
// from the verified token. Row-level security (step 06, part 5) filters by
// company too; the org_id conditions here are the second guard, and every
// join carries org_id so no other company's row can join in.

// One page of orders, newest first, with their totals.
// $2 from, $3 to: date range (null = open)
// $4 customer: exact email, or part of the name (null = any). $5 is the same
//    text made safe for ILIKE, so a % or _ the model types is matched literally
// $6 product: part of a product name the order must contain (null = any)
// $7, $8 cursor: the date and id of the last order on the previous page, or
//    null for the first page. Keyset pagination: "orders older than this
//    one", so a new order doesn't shift the pages the way OFFSET would.
// $9 page size + 1, so one extra row says whether another page exists.
const MATCHING = `
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
 WHERE o.org_id = $1
   AND ($2::date IS NULL OR o.order_date >= $2::date)
   AND ($3::date IS NULL OR o.order_date <= $3::date)
   AND ($4::text IS NULL OR lower(cu.email) = lower($4::text) OR cu.name ILIKE '%' || $5::text || '%')
   AND ($6::text IS NULL OR EXISTS (
         SELECT 1
           FROM order_items x
           JOIN products p ON p.org_id = x.org_id AND p.product_id = x.product_id
          WHERE x.org_id = o.org_id AND x.order_id = o.order_id
            AND p.name ILIKE '%' || $6::text || '%'))`;

export const LIST_ORDERS_PAGE = `
  SELECT o.order_id::text                                AS order_id,
         o.order_no,
         to_char(o.order_date, 'YYYY-MM-DD')             AS order_date,
         cu.name                                         AS customer,
         cu.city,
         (SELECT count(*) FROM order_items oi
           WHERE oi.org_id = o.org_id AND oi.order_id = o.order_id)::int AS products,
         (SELECT round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2) FROM order_items oi
           WHERE oi.org_id = o.org_id AND oi.order_id = o.order_id)::float8 AS total
  ${MATCHING}
     AND ($7::date IS NULL OR (o.order_date, o.order_id) < ($7::date, $8::bigint))
   ORDER BY o.order_date DESC, o.order_id DESC
   LIMIT $9`;

// How many orders match the filters in all, and their value: one small
// summary, so the model can answer "how many?" without paging through all.
export const LIST_ORDERS_TOTALS = `
  SELECT count(*)::int AS orders,
         coalesce((SELECT round(sum(oi.quantity * oi.unit_price), 2)
                     FROM order_items oi
                    WHERE oi.org_id = $1
                      AND oi.order_id IN (SELECT o.order_id ${MATCHING})), 0)::float8 AS total
  ${MATCHING}`;

// ILIKE treats % and _ as wildcards and \ as the escape. Escape them, so a
// search for "50%" means the text "50%".
export function likeSafe(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// --- create_order -----------------------------------------------------------

// The customer, by exact email or exact name, ignoring case.
export const FIND_CUSTOMER = `
  SELECT customer_id::text AS customer_id, name, email, city
    FROM customers
   WHERE org_id = $1 AND (lower(email) = lower($2) OR lower(name) = lower($2))`;

// The products, by exact name ignoring case, with today's list price.
export const FIND_PRODUCTS = `
  SELECT product_id::text AS product_id, name, list_price::text AS list_price
    FROM products
   WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;

// Two orders created at the same moment must not both take SO-0185. This
// lock lets one create_order per company pick a number at a time; it ends
// with the transaction, so it works through Hyperdrive's pooled connections.
export const LOCK_ORDER_NUMBERS = `SELECT pg_advisory_xact_lock(hashtextextended('order-numbers:' || $1, 0))`;

// At least four digits. Not a plain lpad(..., 4): that CUTS a longer number,
// so the order after SO-9999 would get SO-1000 again. Bulk imports (step 12)
// make numbers that high likely.
export const NEXT_ORDER_NO = `
  SELECT 'SO-' || CASE WHEN n < 10000 THEN lpad(n::text, 4, '0') ELSE n::text END AS order_no
    FROM (SELECT coalesce(max(substring(order_no FROM 4)::int), 0) + 1 AS n FROM orders WHERE org_id = $1) AS next`;

// $5 is the draft it came from (step 11), or null for create_order.
export const INSERT_ORDER = `
  INSERT INTO orders (org_id, order_no, customer_id, order_date, draft_id)
  VALUES ($1, $2, $3::bigint, $4::date, $5::uuid)
  RETURNING order_id::text AS order_id`;

// Copies each product's CURRENT list price into unit_price: the copy on
// purpose from step 05, so this order keeps the price paid today even when
// the list price changes later. The price comes from the database, never
// from the model.
export const INSERT_ORDER_ITEMS = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2::bigint, p.product_id, i.quantity, p.list_price
    FROM unnest($3::bigint[], $4::int[]) AS i(product_id, quantity)
    JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
  RETURNING product_id::text AS product_id, quantity, unit_price::float8 AS unit_price`;

// --- submit_draft (step 11) -------------------------------------------------

// The order a draft has already become, if any: how a retried submit finds
// the first one instead of recording it again (migration 0012).
export const FIND_ORDER_BY_DRAFT = `
  SELECT o.order_id::text AS order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer
    FROM orders o
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
   WHERE o.org_id = $1 AND o.draft_id = $2::uuid`;

export const FIND_ORDER_LINES = `
  SELECT p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price
    FROM order_items oi
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
   WHERE oi.org_id = $1 AND oi.order_id = $2::bigint
   ORDER BY p.name`;

// --- start_order (step 09) --------------------------------------------------

// The catalogue for the order form: product names and today's list prices,
// alphabetical. $2 is the most to return + 1, so one extra row says the list
// was cut short.
export const START_ORDER_PRODUCTS = `
  SELECT name, list_price::float8 AS list_price
    FROM products
   WHERE org_id = $1
   ORDER BY name
   LIMIT $2`;

// Customers for the order form, the ones who ordered most recently first.
// The email is what create_order matches on when two customers share a name.
export const START_ORDER_CUSTOMERS = `
  SELECT cu.name, cu.email, cu.city
    FROM customers cu
    LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
   WHERE cu.org_id = $1
   GROUP BY cu.customer_id, cu.name, cu.email, cu.city
   ORDER BY max(o.order_date) DESC NULLS LAST, cu.name
   LIMIT $2`;

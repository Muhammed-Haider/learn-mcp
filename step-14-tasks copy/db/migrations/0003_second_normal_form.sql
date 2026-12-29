-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: in a table whose key has several columns, every other column must
-- depend on the WHOLE key, not on just part of it.
--
-- What breaks it in staging.sales_1nf, whose key is (order_no, product_name):
-- - order_date, customer_name, customer_email and customer_city depend on
--   order_no alone: every line of SO-0042 repeats the same date and customer.
-- - product_category depends on product_name alone: every 'Keyboard' row
--   repeats 'Accessories'.
-- Only quantity and unit_price depend on both: how many of THIS product were
-- on THIS order, and what was paid for it on that day.
--
-- The fix: move each partial dependency to a table keyed by the part it
-- depends on.
--   staging.orders_2nf       key order_no      -> date and customer details
--   staging.products_2nf     key product_name  -> category and list price
--   staging.order_lines_2nf  key (order_no, product_name) -> quantity, unit_price
-- The customer still lives inside orders_2nf, so Ayesha's city still repeats
-- on each of her orders (and still disagrees). That is a 3NF problem.

CREATE TABLE staging.orders_2nf (
  order_no       text NOT NULL PRIMARY KEY,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL
);

CREATE TABLE staging.products_2nf (
  product_name     text          NOT NULL PRIMARY KEY,
  product_category text          NOT NULL,
  list_price       numeric(10,2) NOT NULL  -- today's catalogue price
);

CREATE TABLE staging.order_lines_2nf (
  order_no     text          NOT NULL REFERENCES staging.orders_2nf (order_no),
  product_name text          NOT NULL REFERENCES staging.products_2nf (product_name),
  quantity     integer       NOT NULL,
  unit_price   numeric(10,2) NOT NULL,  -- what this customer paid that day
  PRIMARY KEY (order_no, product_name)
);

-- One row per order. DISTINCT is safe: within an order these columns never
-- differ (each order was typed in one go).
INSERT INTO staging.orders_2nf
SELECT DISTINCT order_no, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_1nf;

-- One row per product. The list price is the price on its most recent sale,
-- so the Wireless Mouse gets its new July price (1,980), not the old 1,800.
INSERT INTO staging.products_2nf
SELECT DISTINCT ON (product_name) product_name, product_category, unit_price
  FROM staging.sales_1nf
 ORDER BY product_name, order_date DESC;

INSERT INTO staging.order_lines_2nf
SELECT order_no, product_name, quantity, unit_price
  FROM staging.sales_1nf;

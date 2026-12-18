-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds ONE value, and every row can be picked out by a
-- key. No lists in a cell, no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, product_category,
-- unit_price and quantity. Three rows (SO-0181, SO-0182, SO-0183) hold a whole
-- order in one row, e.g. product_name = 'Keyboard; Laptop Stand; HDMI Cable 2m'.
-- Postgres can't SUM a price hidden inside '2500.00; 3200.00; 900.00', can't
-- JOIN on one product in a list, and can't check that each price is a number.
-- And the row has no real key: row_no is just the sheet's line number.
--
-- The fix: staging.sales_1nf, one row per product per order, with real types
-- (date, numeric, integer) and a real key: (order_no, product_name), because
-- one order lists each product once. Customer and product details still
-- repeat on every row; 1NF doesn't fix that, 2NF and 3NF do.

CREATE TABLE staging.sales_1nf (
  order_no         text          NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL,
  quantity         integer       NOT NULL,
  PRIMARY KEY (order_no, product_name)
);

-- string_to_array splits "A; B" into {A,B}; unnest with several arrays walks
-- them side by side, so the 2nd product gets the 2nd category, price and
-- quantity. A row with one value per cell simply yields one row.
INSERT INTO staging.sales_1nf
SELECT f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(item.product_name), trim(item.product_category),
       trim(item.unit_price)::numeric(10,2), trim(item.quantity)::integer
  FROM staging.flat_sales f
 CROSS JOIN LATERAL unnest(
         string_to_array(f.product_name, ';'),
         string_to_array(f.product_category, ';'),
         string_to_array(f.unit_price, ';'),
         string_to_array(f.quantity, ';')
       ) AS item (product_name, product_category, unit_price, quantity);

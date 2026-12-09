-- Three anomalies in staging.flat_sales: the problems that repeating facts on
-- every row causes. Run on your dev branch (never step-05) with
--   npm run db:query -- db/queries/anomalies.sql
-- Every change below happens inside BEGIN ... ROLLBACK, so the data is put
-- back afterwards and you can run this file as often as you like.

-- 1. UPDATE ANOMALY: one fact, stored on many rows, can disagree with itself.
-- Ayesha Traders moved to Islamabad, but only some rows were changed.
SELECT customer_name, customer_city, count(*) AS rows
  FROM staging.flat_sales
 WHERE customer_name = 'Ayesha Traders'
 GROUP BY customer_name, customer_city;
-- Which is her real city? The sheet can't say. And fixing it means updating
-- every one of her rows; miss one and the problem is back:
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Islamabad'
 WHERE customer_name = 'Ayesha Traders' AND order_date >= DATE '2026-09-01';
SELECT customer_city, count(*) AS rows_after_partial_fix
  FROM staging.flat_sales WHERE customer_name = 'Ayesha Traders' GROUP BY customer_city;
ROLLBACK;

-- 2. INSERT ANOMALY: you can't record a fact until an unrelated fact exists.
-- Stockroom wants to add a new product, a "USB Hub 4-port" at 3,500 PKR, before
-- anyone buys it. Every row is an order line, so the sheet has nowhere to put
-- a product without an order: order_no, order_date and the customer are all
-- required. This INSERT fails with a NOT NULL error:
BEGIN;
INSERT INTO staging.flat_sales (row_no, product_name, product_category, unit_price, quantity)
VALUES (9999, 'USB Hub 4-port', 'Accessories', '3500.00', '0');
ROLLBACK;
-- (The only "fix" is a fake order with a made-up customer, which then shows up
-- in every sales total.)

-- 3. DELETE ANOMALY: deleting one fact wipes out others you wanted to keep.
-- Quetta Computer Point cancels order SO-0184. Delete the order line...
BEGIN;
DELETE FROM staging.flat_sales WHERE order_no = 'SO-0184';
-- ...and the shop's email and city are gone, and so is everything known about
-- the HD Webcam (its price and category), because that row was the only copy:
SELECT
  (SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Quetta Computer Point') AS quetta_rows_left,
  (SELECT count(*) FROM staging.flat_sales WHERE product_name = 'HD Webcam')            AS webcam_rows_left;
ROLLBACK;

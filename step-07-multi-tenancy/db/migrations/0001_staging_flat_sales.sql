-- 0001: the messy spreadsheet, loaded as is.
--
-- This is how Stockroom's customer keeps its sales today: one big sheet, one
-- row per order line, with the customer's and the product's details typed out
-- again on every row. We load it into a separate `staging` schema, exactly as
-- it arrives, so the normalized tables in later migrations can be built FROM
-- it and checked AGAINST it. Nothing in the server reads staging directly.
--
-- Columns are typed loosely on purpose, the way a spreadsheet export is:
-- product_name, product_category, unit_price and quantity are text, because a
-- few rows squeeze several products into one cell ("A; B"). That breaks 1NF,
-- which the next migration fixes.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  row_no           integer PRIMARY KEY,   -- the sheet's row number
  order_no         text    NOT NULL,      -- e.g. SO-0042; repeats on every line of the order
  order_date       date    NOT NULL,
  customer_name    text    NOT NULL,      -- repeated on every row for this customer
  customer_email   text    NOT NULL,
  customer_city    text    NOT NULL,
  product_name     text    NOT NULL,      -- sometimes "A; B": several products in one cell
  product_category text    NOT NULL,
  unit_price       text    NOT NULL,      -- price at the time of sale, in PKR
  quantity         text    NOT NULL
);

-- A year of sales (Dec 2025 to Nov 2026): 180 orders of 1 to 3 lines, for 12
-- shops buying from a catalogue of 12 products. Generated with fixed arithmetic
-- instead of random(), so every branch gets exactly the same rows and the
-- anomaly queries in db/queries/anomalies.sql always show the same results.
WITH customers (c, name, email, city) AS (
  VALUES
    (0,  'Ayesha Traders',        'orders@ayeshatraders.pk',  'Lahore'),
    (1,  'Bilal Electronics',     'bilal@bilalelec.pk',       'Karachi'),
    (2,  'City Mobile Hub',       'buy@citymobilehub.pk',     'Rawalpindi'),
    (3,  'Darya Computers',       'accounts@daryacomp.pk',    'Hyderabad'),
    (4,  'Faisal Tech Store',     'faisal@faisaltech.pk',     'Faisalabad'),
    (5,  'Gulberg Gadgets',       'hello@gulberggadgets.pk',  'Lahore'),
    (6,  'Hamza Wholesale',       'hamza@hamzawholesale.pk',  'Multan'),
    (7,  'Indus Office Supplies', 'orders@indusoffice.pk',    'Karachi'),
    (8,  'Jinnah Market Mart',    'jmm@jinnahmart.pk',        'Islamabad'),
    (9,  'Khyber Digital',        'sales@khyberdigital.pk',   'Peshawar'),
    (10, 'Lyallpur Links',        'info@lyallpurlinks.pk',    'Faisalabad'),
    (11, 'Margalla IT',           'purchase@margallait.pk',   'Islamabad')
),
products (p, name, category, price) AS (
  VALUES
    (0,  'USB-C Cable 1m',         'Cables',       450.00),
    (1,  'HDMI Cable 2m',          'Cables',       900.00),
    (2,  'Ethernet Cable 5m',      'Cables',       700.00),
    (3,  'Wireless Mouse',         'Accessories', 1800.00),
    (4,  'Keyboard',               'Accessories', 2500.00),
    (5,  'Laptop Stand',           'Accessories', 3200.00),
    (6,  '20W Fast Charger',       'Power',       2200.00),
    (7,  'Power Bank 10000mAh',    'Power',       4500.00),
    (8,  'Surge Protector',        'Power',       3000.00),
    (9,  'Bluetooth Earbuds',      'Audio',       5500.00),
    (10, 'Wired Headphones',       'Audio',       2800.00),
    (11, 'Portable Speaker',       'Audio',       7500.00)
),
orders AS (
  SELECT n AS order_n,
         DATE '2025-12-01' + (n * 364) / 180 AS order_date,
         (n * 7 + n / 13) % 12 AS c,
         1 + n % 3 AS line_count
    FROM generate_series(1, 180) AS n
),
lines AS (
  SELECT o.*, l,
         (o.order_n * 5 + l * 3) % 12 AS p,
         1 + (o.order_n + l) % 5 AS qty
    FROM orders o
   CROSS JOIN LATERAL generate_series(1, o.line_count) AS l
)
INSERT INTO staging.flat_sales
  (row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT row_number() OVER (ORDER BY order_n, l),
       'SO-' || lpad(order_n::text, 4, '0'),
       order_date,
       cu.name,
       cu.email,
       -- Ayesha Traders moved to Islamabad in June 2026. Whoever kept the sheet
       -- typed the new city on some of the later rows and copied the old one
       -- onto others, so the same customer now has two cities.
       CASE WHEN cu.c = 0 AND order_date >= DATE '2026-06-01' AND order_n % 2 = 0
            THEN 'Islamabad' ELSE cu.city END,
       pr.name,
       pr.category,
       -- The Wireless Mouse went up 10% on 1 July 2026. Old rows keep the old
       -- price, because that is what those customers actually paid.
       to_char(CASE WHEN pr.p = 3 AND order_date >= DATE '2026-07-01'
                    THEN pr.price * 1.10 ELSE pr.price END, 'FM999990.00'),
       qty::text
  FROM lines
  JOIN customers cu USING (c)
  JOIN products  pr USING (p);

-- Three rows where someone typed a whole order into one row: several products,
-- categories, prices and quantities in one cell each, separated by "; ".
-- (A database can't sum, join or check a value hidden inside a list.)
INSERT INTO staging.flat_sales
  (row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT (SELECT max(row_no) FROM staging.flat_sales) + v.k, v.order_no, v.order_date,
       v.customer_name, v.customer_email, v.customer_city,
       v.product_name, v.product_category, v.unit_price, v.quantity
  FROM (VALUES
    (1, 'SO-0181', DATE '2026-11-28', 'Bilal Electronics', 'bilal@bilalelec.pk', 'Karachi',
        'USB-C Cable 1m; Wireless Mouse', 'Cables; Accessories', '450.00; 1980.00', '2; 1'),
    (2, 'SO-0182', DATE '2026-11-29', 'Margalla IT', 'purchase@margallait.pk', 'Islamabad',
        'Keyboard; Laptop Stand; HDMI Cable 2m', 'Accessories; Accessories; Cables', '2500.00; 3200.00; 900.00', '1; 1; 2'),
    (3, 'SO-0183', DATE '2026-11-30', 'Gulberg Gadgets', 'hello@gulberggadgets.pk', 'Lahore',
        'Bluetooth Earbuds; 20W Fast Charger', 'Audio; Power', '5500.00; 2200.00', '3; 3')
  ) AS v (k, order_no, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity);

-- A one-off: a shop that ordered once, and the only sale ever of a webcam the
-- catalogue added in November. In this sheet, this single row is the ONLY
-- place that shop's email and city, and that product's price and category,
-- are written down. (db/queries/anomalies.sql deletes it to show what is lost.)
INSERT INTO staging.flat_sales
  (row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT max(row_no) + 1, 'SO-0184', DATE '2026-11-30', 'Quetta Computer Point', 'qcp@quettacomputer.pk', 'Quetta',
       'HD Webcam', 'Accessories', '6500.00', '1'
  FROM staging.flat_sales;

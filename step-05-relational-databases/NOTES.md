# Step 05 notes

Live MCP URL: https://learn-mcp-step-05.iamhaider072.workers.dev/mcp

## From a messy spreadsheet to 3NF

The starting point is `staging.flat_sales` (migration `0001`): 364 rows, one per order line, with the customer's name, email and city and the product's name, category and price typed out again on every row. Running `npm run db:query -- db/queries/anomalies.sql` on the dev branch showed its three anomalies:

- **Update:** Ayesha Traders has 24 rows saying Lahore and 8 saying Islamabad. Fixing some rows still leaves two cities.
- **Insert:** a new product ("USB Hub 4-port") can't be added until someone orders it: the insert fails on `order_no NOT NULL`.
- **Delete:** cancelling order SO-0184 deletes the only copy of Quetta Computer Point's email and city, and of the HD Webcam's price.

### 1NF (migration `0002_first_normal_form.sql`)

- **Rule:** one value per cell, and a key that picks out each row.
- **What broke it:** `product_name`, `product_category`, `unit_price` and `quantity` in three rows (SO-0181 to SO-0183) held lists such as `Keyboard; Laptop Stand; HDMI Cable 2m`. Postgres can't sum, join or type-check a value inside a list, and `row_no` is only a line number, not a real key.
- **Fix:** `staging.sales_1nf`, one row per product per order, with real types and the key `(order_no, product_name)`. 364 rows became 368.

### 2NF (migration `0003_second_normal_form.sql`)

- **Rule:** with a key of several columns, every other column depends on the whole key.
- **What broke it:** with key `(order_no, product_name)`, `order_date` and the customer columns depend on `order_no` alone, and `product_category` on `product_name` alone. Only `quantity` and `unit_price` need both.
- **Fix:** `staging.orders_2nf` (key `order_no`), `staging.products_2nf` (key `product_name`) and `staging.order_lines_2nf` (key `(order_no, product_name)`).

### 3NF (migration `0004_third_normal_form.sql`)

- **Rule:** no column depends on another non-key column.
- **What broke it:** in `orders_2nf`, the customer's name and city depend on the customer (`customer_email`), not on the order: order, then customer, then city is a chain, so the city still repeats per order. In `products_2nf`, the category is typed out as text on every product.
- **Fix:** the final tables in the `public` schema: `categories`, `customers`, `products`, `orders` and `order_items`. Each customer and category is stored once, and orders and products point at them by key. Ayesha's city became one row, and choosing Islamabad was a person's decision, recorded in the migration, because the data couldn't tell.

### The copy on purpose

`order_items.unit_price` repeats a price `products.list_price` also holds, which 3NF would normally remove. They are different facts: `list_price` is today's price (the Wireless Mouse is now 1,980), and `unit_price` is what the customer paid that day (1,800 before July). Without the copy, raising a price would rewrite old invoices and last year's revenue.

### Company in every key

Every row has `org_id`, the company from the step 04 token, and it is part of every primary key and every foreign key (book lesson 19.7). An order of one company can't point at another company's customer: the foreign key `(org_id, customer_id)` finds no such row, and Postgres refuses it. The sample data belongs to a demo company, `demo-stockroom`; `npm run db:seed -- <company-id>` copies it into a real company.

### Constraints

- `NOT NULL` on every column.
- `CHECK`: quantity above 0, prices not negative, the email's shape, names and cities not blank, order numbers like `SO-0001`.
- `UNIQUE`: one email per customer, one name per product and category, and one order number per order, each within a company.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    products {
        text org_id PK, FK
        bigint product_id PK
        bigint category_id FK
        text name "UNIQUE per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK, FK
        bigint order_id PK
        text order_no "UNIQUE per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        bigint order_id PK, FK
        bigint product_id PK, FK
        integer quantity "above 0"
        numeric unit_price "price paid: copy on purpose"
    }
```

## In my own words

- In the spreadsheet there could be multiple records of the same customer, so when one is updated I have to update it everywhere. With a customers table, orders refer to the customer by id only.
- The anomaly that hurts most is the delete anomaly: cancelling one order wiped out the only copy of a customer's details.
- D1 is the sign-in database and Neon is the business database. We keep them separate, so if one is exposed the other is protected.
- org_id is in the keys so every row can be traced back to its own company's rows, and we don't have to write duplicates.
- We don't let the AI write SQL, because anyone could inject a prompt to steer it or expose the database.

## Reflection

- What I learned: why the business database and the auth database are kept separate, why we use Postgres, and to be diligent when writing SQL queries.
- What was hard and how I got past it: the anomalies were hard; I got past them by really slowing down and trying to understand each one.
- What I will learn next on my own: the next step, whatever it is, and I will reread normalization.

-- 0009: SEARCH BY MEANING with pgvector (book lessons 19.13 to 19.16)
--
-- Policy documents are split into passages, one numbered rule per row, and
-- each passage is stored with its embedding: 1,024 numbers from bge-m3 on
-- Workers AI (field guide F4). A search embeds the question with the same
-- model and returns the passages whose embeddings point the closest way
-- (cosine distance, <=>), each with its document and line to cite.
--
-- Same database, same rules as every other business table:
-- - org_id is in every primary and foreign key, so a passage can only
--   belong to a document of its own company.
-- - Forced row-level security with USING and WITH CHECK, exactly as in 0006,
--   so a search sees only the company set for the transaction.
-- - The company (org_id) and the embedding sit on the SAME row. Lesson 19.13:
--   with the embedding in a table of its own, a vector index picked its
--   candidates across every company and the search lost right answers.
-- - Each embedding records the model that made it. Vectors from two models
--   can't be compared, so a search reads only the current model's rows.
-- - No vector index yet: at a dozen passages per company an exact scan is
--   fast and exact. Step 08's last prompt checks with EXPLAIN and adds one.
--
-- Runs on every tenant database (npm run db:migrate:all), so the dedicated
-- company has the same tables in its own database.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id       text        NOT NULL,
  document_id  text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title        text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id           text    NOT NULL,
  document_id      text    NOT NULL,
  -- The line in the document, counting the title and blank lines, so a
  -- person opening the document finds the rule on the line the answer cites.
  line             integer NOT NULL CHECK (line > 0),
  content          text    NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  embedding        vector(1024) NOT NULL,
  embedding_model  text    NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing or deleting a document takes its passages with it.
  FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products by meaning: one plain sentence per product, and its embedding.
-- Both may be empty until `npm run embed` fills the embedding, and a search
-- skips products without one.
ALTER TABLE products
  ADD COLUMN description           text CHECK (length(description) <= 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text;

-- The sample products' descriptions, for every company that has them (the
-- migration runs as the owner, which row-level security doesn't filter).
UPDATE products SET description = v.description
  FROM (VALUES
    ('20W Fast Charger',     'A 20-watt USB-C wall charger that charges phones and tablets quickly.'),
    ('Bluetooth Earbuds',    'Wireless in-ear headphones with a charging case, for calls and music on the go.'),
    ('Ethernet Cable 5m',    'A five-metre network cable for a fast, stable wired internet connection.'),
    ('HD Webcam',            'A 1080p camera with a built-in microphone for video calls and online meetings.'),
    ('HDMI Cable 2m',        'A two-metre cable that connects a laptop or console to a TV or monitor.'),
    ('Keyboard',             'A full-size wired keyboard for typing at a desk.'),
    ('Laptop Stand',         'An adjustable aluminium stand that raises a laptop screen to eye level.'),
    ('Portable Speaker',     'A battery-powered Bluetooth speaker for music anywhere.'),
    ('Power Bank 10000mAh',  'A pocket battery that recharges a phone two or three times away from a socket.'),
    ('Surge Protector',      'A power strip that protects computers and appliances from voltage spikes.'),
    ('USB-C Cable 1m',       'A one-metre cable for charging and syncing USB-C phones and laptops.'),
    ('Wired Headphones',     'Over-ear headphones with a 3.5 mm plug, no charging needed.'),
    ('Wireless Mouse',       'A cordless mouse with a USB receiver, for laptops and desktops.')
  ) AS v(name, description)
 WHERE products.name = v.name;

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker searches both tables, and add_policy_document (admin only,
-- checked in the tool) replaces a document: delete the old version, insert
-- the new. Products stay read-only for the connector (0005): their
-- embeddings are filled by `npm run embed`, which runs as the owner.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO stockroom_app;
GRANT SELECT, INSERT, DELETE ON policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER;

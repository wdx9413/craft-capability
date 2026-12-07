-- Valid SQL, but no CREATE TABLE: generate-docs must fail rather than write
-- an empty ERD.
CREATE INDEX idx_customers_email ON customers (email);

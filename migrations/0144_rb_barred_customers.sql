-- Customers barred ("Spærret") in Rackbeat — a read-only mirror, Rackbeat is master.
-- Rewritten hourly (:15) by the hubspot-sales-sync worker. Joined to
-- sales_deals.company_rackbeat_id (the Rackbeat customer number) to keep barred
-- customers off "Customers Needing Attention".
-- Lives ONCE in the prod portal-db (read via SALES_DB by every environment);
-- apply the SQL directly, not `d1 migrations apply`.

CREATE TABLE IF NOT EXISTS rb_barred_customers (
  customer_number TEXT PRIMARY KEY
);

-- 0140_todo_lists.sql — Sheets → Todo Lists (edit access): named lists of
-- products to check for content (3D box, flat front, content / people
-- photos, categories). Per environment (app DB) like sales_sheets. Apply to both:
--   wrangler d1 execute portal-db-dev --remote --file=migrations/0140_todo_lists.sql
--   wrangler d1 execute portal-db     --remote --file=migrations/0140_todo_lists.sql

CREATE TABLE IF NOT EXISTS todo_lists (
	id          TEXT PRIMARY KEY,
	name        TEXT NOT NULL,
	created_by  TEXT,
	created_at  TEXT NOT NULL DEFAULT (datetime('now')),
	updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A product is its sheet SKU, stored exactly as on the sheet.
CREATE TABLE IF NOT EXISTS todo_list_items (
	list_id   TEXT NOT NULL REFERENCES todo_lists(id) ON DELETE CASCADE,
	sku       TEXT NOT NULL,
	added_by  TEXT,
	added_at  TEXT NOT NULL DEFAULT (datetime('now')),
	PRIMARY KEY (list_id, sku)
);
CREATE INDEX IF NOT EXISTS idx_todo_list_items_sku ON todo_list_items (lower(sku));

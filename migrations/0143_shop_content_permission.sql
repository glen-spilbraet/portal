-- Shop Content (Sales → Shop Content): publisher/series webshop landing-page
-- content moved out of Admin and got its own access flag on permission sets.
-- App DB — apply to BOTH portal-db (prod) and portal-db-dev (preview).
-- Apply SQL directly, do NOT use d1 migrations apply:
--   npx wrangler d1 execute portal-db-dev --remote --file=migrations/0143_shop_content_permission.sql
--   npx wrangler d1 execute portal-db     --remote --file=migrations/0143_shop_content_permission.sql
ALTER TABLE permission_sets ADD COLUMN access_shop_content INTEGER DEFAULT 0;

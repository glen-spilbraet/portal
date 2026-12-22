-- Tasks (/tasks board tool) is no longer admin-only: it gets its own access
-- flag on permission sets (top menu item "Tasks", between Stats and Sales).
-- Existing sets start without it; admins and users without a set always have it.
-- App DB — apply to BOTH portal-db (prod) and portal-db-dev (preview).
-- Apply SQL directly, do NOT use d1 migrations apply:
--   npx wrangler d1 execute portal-db-dev --remote --file=migrations/0147_tasks_permission.sql
--   npx wrangler d1 execute portal-db     --remote --file=migrations/0147_tasks_permission.sql
ALTER TABLE permission_sets ADD COLUMN access_tasks INTEGER DEFAULT 0;

-- Marketing wheel: activities can be put into groups; the group holds the colour.
-- An activity without a group keeps its own colour.
-- Lives in the per-env `DB` binding — apply to BOTH portal-db and portal-db-dev.

CREATE TABLE IF NOT EXISTS wheel_activity_groups (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT '#F57832',
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE wheel_activities ADD COLUMN group_id TEXT;

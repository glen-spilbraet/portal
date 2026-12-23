-- Task templates (Tasks → Templates): a named set of tasks that is created in
-- one go. Task names may hold [key] (and [date]); each task's due date is an
-- offset in days from the date given when the template is used.
-- Lives in the per-env `DB` binding (portal-db / portal-db-dev).

CREATE TABLE IF NOT EXISTS task_templates (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL DEFAULT '',
  board_id   TEXT,                                  -- default board for the created tasks
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by TEXT
);

CREATE TABLE IF NOT EXISTS task_template_items (
  id             TEXT PRIMARY KEY,
  template_id    TEXT NOT NULL,
  name           TEXT NOT NULL DEFAULT '',          -- e.g. "Newsletter about [key]"
  offset_days    INTEGER NOT NULL DEFAULT 0,        -- negative = days before [date]
  assignee_email TEXT,                              -- allowed_users.email
  priority       TEXT NOT NULL DEFAULT 'medium',    -- low|medium|high|critical
  position       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_task_template_items_tpl ON task_template_items(template_id);

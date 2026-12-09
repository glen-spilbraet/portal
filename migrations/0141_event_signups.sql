-- 0141_event_signups.sql — Event sign-ups.
-- Each event can have a sign-up link: none (NULL), an external URL (the venue's own
-- sign-up) or a self-hosted Portal page /signup/<code> that stores sign-ups below.
-- Apply to BOTH portal-db-dev and portal-db (DB binding, per environment).
-- ALTER ADD COLUMN is not idempotent: check the columns before re-running.

ALTER TABLE event ADD COLUMN signup_mode TEXT;                      -- NULL | 'external' | 'hosted'
ALTER TABLE event ADD COLUMN signup_url TEXT;                       -- external sign-up URL
ALTER TABLE event ADD COLUMN signup_code TEXT;                      -- public code for /signup/<code>
ALTER TABLE event ADD COLUMN signup_open INTEGER NOT NULL DEFAULT 1; -- self-hosted: taking sign-ups?
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_signup_code ON event (signup_code);

CREATE TABLE IF NOT EXISTS event_signup (
	id          TEXT PRIMARY KEY,
	event_id    TEXT NOT NULL,
	first_name  TEXT NOT NULL,
	last_name   TEXT NOT NULL,
	email       TEXT NOT NULL,                 -- stored lower-cased
	phone       TEXT NOT NULL,
	user_agent  TEXT,
	created_at  TEXT NOT NULL DEFAULT (datetime('now')),
	UNIQUE (event_id, email)
);
CREATE INDEX IF NOT EXISTS idx_event_signup_event ON event_signup (event_id, created_at);

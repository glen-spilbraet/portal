-- Staff photo, name, title and phone from the website's employee feed (website admin → Employees),
-- one row per email (src/lib/server/employeeSync.js). A Portal user whose email is here shows these
-- values (read-only on /profile and Admin → Profiles, and in /api/shop/reps); everyone else keeps
-- the profile on allowed_users (migration 0097). Per environment.
--   wrangler d1 execute portal-db-dev --remote --file=migrations/0146_website_employees.sql
--   wrangler d1 execute portal-db --remote --file=migrations/0146_website_employees.sql
CREATE TABLE IF NOT EXISTS website_employees (
	email       TEXT PRIMARY KEY,            -- lower case
	employee_id INTEGER,                     -- the website's id
	name        TEXT,                        -- the first name they go by
	full_name   TEXT,                        -- name on articles (authors only)
	title       TEXT,                        -- Danish job title
	titles      TEXT,                        -- JSON { dk, se, no }
	phone       TEXT,
	photo       TEXT,                        -- full address of the square photo on the website
	team        TEXT,
	visible     INTEGER NOT NULL DEFAULT 1,  -- shown on the website's About page
	changed_at  TEXT NOT NULL                -- when this row last changed here
);

-- One row: where the feed was last read from, its ETag (sent back as If-None-Match) and how it went.
CREATE TABLE IF NOT EXISTS website_employee_feed (
	id         INTEGER PRIMARY KEY CHECK (id = 1),
	url        TEXT,
	etag       TEXT,
	checked_at TEXT,
	changed_at TEXT,
	error      TEXT
);

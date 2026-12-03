-- 0139_event_sku_website.sql — per product on an event: is it shown on the
-- public website's events page? Tagging a product on an event is also what
-- publisher reporting counts, and some tags must not be public: the puzzle of
-- a puzzle championship is secret until the day, and an Unmatched tournament
-- tags every set but should show one or two. Hidden products stay tagged for
-- reporting and never leave the Portal (GET /api/shop/events leaves them out).
-- On by default.
ALTER TABLE event_sku ADD COLUMN show_on_website INTEGER NOT NULL DEFAULT 1;

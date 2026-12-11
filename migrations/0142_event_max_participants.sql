-- 0142_event_max_participants.sql — max participants per event.
-- NULL = no limit. Our sign-up page stops taking sign-ups at the limit; the website
-- feed sends it with the number signed up. Apply to BOTH portal-db-dev and portal-db.
-- ALTER ADD COLUMN is not idempotent: check the column before re-running.
ALTER TABLE event ADD COLUMN max_participants INTEGER;

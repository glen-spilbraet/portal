-- 0138_event_type_website.sql — which event types the public website shows.
-- The website's events page (spilbraet.dk) lists upcoming planned/confirmed
-- events from GET /api/shop/events, but only for types switched on here, so
-- internal and B2B types (Nordic Retailer Day, trade fairs) never show.
-- website_name = what the type is called on the website (the internal name
-- can be "Event - Themed Game Day"); empty = the internal name.
ALTER TABLE event_type ADD COLUMN show_on_website INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_type ADD COLUMN website_name TEXT;

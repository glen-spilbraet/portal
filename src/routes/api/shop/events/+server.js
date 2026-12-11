import { json, error } from '@sveltejs/kit';
import { requireFeedKey } from '$lib/server/shopFeedAuth.js';
import { listWebsiteEvents } from '$lib/server/events.js';
import { purgeOldSignupsSometimes } from '$lib/server/eventSignups.js';

/**
 * GET /api/shop/events — upcoming events for the public website's events page.
 * Only events that are planned or confirmed, whose last day is today or later
 * (Copenhagen date), and whose type has "Show on website" switched on
 * (Events → Event types). Soonest first.
 *
 *   { generated_at, events: [{ id, title, status: 'planned'|'confirmed',
 *       type: { id, name },            // internal type name; the website doesn't show it
 *       date, end_date,                // YYYY-MM-DD; end_date null for one day
 *       start_time, end_time,          // HH:MM or null
 *       entry_fee, entry_fee_currency, // null = not stated
 *       venue: { name, address, city, country } | null,
 *       signup_url,                    // where to sign up (the venue's page or ours), or null
 *       signup_open,                   // false = our page is closed or full; null when no link
 *       signup_full,                   // true = our page has reached max_participants; null when no link
 *       max_participants,              // null = no limit
 *       signed_up,                     // sign-ups on our page; null for the venue's own page or no link
 *       skus: ['LPFI403', …] }] }      // featured products, in order
 *
 * Nothing internal is included (notes, contacts, participants, share token).
 * Auth: `Authorization: Bearer <WEBSITE_FEED_KEY or SHOP_FEED_KEY>`. Read-only.
 */
export async function GET({ request, platform, url }) {
	const env = platform?.env;
	requireFeedKey(request, env);
	if (!env?.DB) error(500, 'Database unavailable');
	const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Copenhagen' });
	await purgeOldSignupsSometimes(env.DB);
	const events = await listWebsiteEvents(env.DB, today, url.origin, env);
	return json({ generated_at: new Date().toISOString(), events }, { headers: { 'Cache-Control': 'no-store' } });
}

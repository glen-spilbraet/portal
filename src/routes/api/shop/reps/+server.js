import { json, error } from '@sveltejs/kit';
import { requireShopKey } from '$lib/server/shopFeedAuth.js';
import { repsFeed } from '$lib/server/employeeSync.js';

/**
 * GET /api/shop/reps — Portal users' profiles for the B2B shop's "Din
 * sælger" widget, matched there by email with Rackbeat's "Vores reference".
 * Photo, name, title and phone are the website's (employee feed, employeeSync.js)
 * for users whose email is in it; the Portal's own profile otherwise.
 * Bearer SHOP_FEED_KEY. Read-only.
 */
export async function GET({ request, platform, url }) {
	const env = platform?.env;
	requireShopKey(request, env);
	if (!env?.DB) error(500, 'Database unavailable');
	return json(await repsFeed(env.DB, url.origin), { headers: { 'Cache-Control': 'no-store' } });
}

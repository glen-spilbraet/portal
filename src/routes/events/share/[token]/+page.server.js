import { error } from '@sveltejs/kit';
import { getEventByToken } from '$lib/server/events.js';
import { getProductBySku } from '$lib/server/mcpProducts.js';
import { getBadgesForSkus } from '$lib/server/awards.js';
import { listSignups, hostedSignupUrl } from '$lib/server/eventSignups.js';

// Public venue page — the unguessable share token is the authorisation.
export async function load({ params, platform, url }) {
	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');

	const event = await getEventByToken(db, params.token);
	if (!event) error(404, 'This event link is not valid.');

	const today = new Date().toISOString().slice(0, 10);
	const [badges, products] = await Promise.all([
		getBadgesForSkus(db, event.skus, today),
		Promise.all(event.skus.map((s) => getProductBySku(db, s, undefined, url.origin).catch(() => null))),
	]);

	// Our own sign-up page: the venue gets the link to share + how many signed up (no names).
	const hosted = event.signup_mode === 'hosted' && event.signup_code;
	const signup = hosted
		? { url: hostedSignupUrl(event.signup_code, event.venue_country, url.origin, platform?.env), open: !!event.signup_open, max: event.max_participants ?? null, count: (await listSignups(db, event.id).catch(() => [])).length }
		: null;

	// Public page: internal notes stay internal.
	const { notes, signup_code, signup_url, signup_mode, signup_open, ...rest } = event;
	// …and so does who uploaded each file.
	const assets = event.assets.map(({ uploaded_by, ...a }) => a);
	const publicEvent = { ...rest, assets };

	return {
		event: publicEvent,
		products: products.filter(Boolean),
		signup,
		badges,
		marketing: assets.filter((a) => a.category === 'marketing'),
		media: assets.filter((a) => a.category === 'media'),
	};
}

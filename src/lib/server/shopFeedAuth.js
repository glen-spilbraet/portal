import { error } from '@sveltejs/kit';

/**
 * Constant-time compare so the key can't be guessed byte by byte.
 * @param {string | null} a
 * @param {string | undefined} b
 */
function safeEqual(a, b) {
	if (!a || !b) return false;
	const x = new TextEncoder().encode(a);
	const y = new TextEncoder().encode(b);
	let diff = x.length ^ y.length;
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	return diff === 0;
}

/**
 * Guard for the B2B shop's feed endpoints: `Authorization: Bearer <SHOP_FEED_KEY>`.
 * @param {Request} request
 * @param {{ SHOP_FEED_KEY?: string } | undefined} env
 */
export function requireShopKey(request, env) {
	const auth = request.headers.get('authorization') ?? '';
	const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;
	if (!safeEqual(bearer, env?.SHOP_FEED_KEY)) error(401, 'Unauthorised');
}

/**
 * Guard for the read-only content feeds (GET /api/shop/products,
 * GET /api/shop/brands and GET /api/shop/events), which the B2B shop and the public website
 * (spilbraet.dk etc.) both read. Accepts the shop's key or the website's own
 * `WEBSITE_FEED_KEY`, so either can be rotated without touching the other.
 * The website key opens ONLY these feeds: the shop's order, purchase and
 * rep endpoints keep requireShopKey.
 * @param {Request} request
 * @param {{ SHOP_FEED_KEY?: string, WEBSITE_FEED_KEY?: string } | undefined} env
 */
export function requireFeedKey(request, env) {
	const auth = request.headers.get('authorization') ?? '';
	const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;
	if (!safeEqual(bearer, env?.SHOP_FEED_KEY) && !safeEqual(bearer, env?.WEBSITE_FEED_KEY)) error(401, 'Unauthorised');
}

/**
 * Guard for endpoints only the public website calls (e.g. event sign-ups):
 * `Authorization: Bearer <WEBSITE_FEED_KEY>`. The shop's key does not open them.
 * @param {Request} request
 * @param {{ WEBSITE_FEED_KEY?: string } | undefined} env
 */
export function requireWebsiteKey(request, env) {
	const auth = request.headers.get('authorization') ?? '';
	const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;
	if (!safeEqual(bearer, env?.WEBSITE_FEED_KEY)) error(401, 'Unauthorised');
}

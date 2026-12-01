import { json, error } from '@sveltejs/kit';
import { buildShopFeed } from '$lib/server/shopFeed.js';
import { requireFeedKey } from '$lib/server/shopFeedAuth.js';

/**
 * GET /api/shop/products — full product-content feed for the B2B shop.
 * ?sku=A&sku=B narrows `products` and `categories.products` to those SKUs, for
 * the shop's instant refresh after a sheet is saved (see hooks.server.js).
 * ?featured=1 returns only the products starred as Featured in the Portal
 * (each product also carries `featured` / `featured_at` in the full feed).
 * ?awards=1 returns only products that have awards/press instances (main or
 * additional product), for the website's award winners page. Built in chunks:
 * buildShopFeed binds each SKU three times and D1 allows ~100 bound values.
 * Auth: `Authorization: Bearer <SHOP_FEED_KEY or WEBSITE_FEED_KEY>`. Read-only; see shopFeed.js.
 */
export async function GET({ request, platform, url }) {
	const env = platform?.env;
	requireFeedKey(request, env);
	if (!env?.DB || !env?.SALES_DB) error(500, 'Database unavailable');

	if (url.searchParams.get('awards') === '1') return json(await awardsFeed(env, url.origin), { headers: { 'Cache-Control': 'no-store' } });

	let skus = url.searchParams.getAll('sku').map((s) => s.trim()).filter(Boolean);
	if (url.searchParams.get('featured') === '1') {
		const rows = (await env.DB.prepare(
			`SELECT sku FROM sales_sheets WHERE featured_at IS NOT NULL AND trim(COALESCE(sku,'')) != '' ORDER BY featured_at DESC`
		).all()).results ?? [];
		skus = rows.map((r) => String(r.sku).trim());
		// None starred: a SKU that matches nothing keeps the normal feed shape
		// (and stops buildShopFeed from treating "no SKUs" as the whole catalogue).
		if (!skus.length) skus = ['__no_featured__'];
	}
	// With ?sku=… every query is narrowed to those products (cheap), instead of
	// building the whole catalogue for one product.
	const feed = await buildShopFeed(env.DB, env.SALES_DB, url.origin, { skus });
	const only = new Set(skus.map((s) => s.toLowerCase()));
	if (only.size) {
		feed.products = feed.products.filter((/** @type {any} */ p) => only.has(String(p.sku).toLowerCase()));
		feed.categories.products = feed.categories.products.filter((/** @type {any} */ r) => only.has(String(r.sku).toLowerCase()));
	}
	if (url.searchParams.get('featured') === '1') {
		// Newest star first.
		const order = new Map(skus.map((s, i) => [s.toLowerCase(), i]));
		feed.products.sort((/** @type {any} */ a, /** @type {any} */ b) => (order.get(String(a.sku).toLowerCase()) ?? 1e9) - (order.get(String(b.sku).toLowerCase()) ?? 1e9));
	}
	return json(feed, { headers: { 'Cache-Control': 'no-store' } });
}

/** SKUs per buildShopFeed call in ?awards=1 (each is bound 3×; D1 allows ~100). */
const AWARD_CHUNK = 30;

/**
 * The feed narrowed to products with award/press instances, built chunk by chunk
 * and merged. Same shape as the full feed; only `products` and
 * `categories.products` are narrowed.
 * @param {any} env @param {string} origin
 */
async function awardsFeed(env, origin) {
	const rows = /** @type {{ sku: string }[]} */ ((await env.DB.prepare(
		`SELECT DISTINCT lower(sku) AS sku FROM (
		   SELECT sku FROM press_instance WHERE sku IS NOT NULL AND sku != ''
		   UNION SELECT sku FROM press_instance_product WHERE sku IS NOT NULL AND sku != '')
		 ORDER BY sku`
	).all()).results ?? []);
	const all = rows.map((r) => r.sku);
	/** @type {string[][]} */
	const chunks = [];
	for (let i = 0; i < all.length; i += AWARD_CHUNK) chunks.push(all.slice(i, i + AWARD_CHUNK));
	if (!chunks.length) chunks.push(['__no_awards__']);
	const feeds = await Promise.all(chunks.map((c) => buildShopFeed(env.DB, env.SALES_DB, origin, { skus: c })));
	const only = new Set(all);
	const feed = feeds[0];
	feed.products = feeds.flatMap((f) => f.products).filter((/** @type {any} */ p) => only.has(String(p.sku).toLowerCase()));
	feed.categories.products = feeds.flatMap((f) => f.categories.products).filter((/** @type {any} */ r) => only.has(String(r.sku).toLowerCase()));
	return feed;
}

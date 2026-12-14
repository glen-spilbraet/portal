import { json, error } from '@sveltejs/kit';
import { requireShopKey } from '$lib/server/shopFeedAuth.js';

/**
 * GET /api/shop/stock — Rackbeat stock per sheet SKU, from the Rackbeat →
 * Sales Sheets mirror (hubspot-sales-sync worker, every 10 minutes at :05,
 * :15 … :55; sales_sheets.rb_*, migration 0120). The B2B shop reads it four
 * minutes after each run, so its in / low / out stock is at most ~15 minutes
 * behind Rackbeat.
 *
 * `as_of` / `status` = the mirror's last run (rb_sync_meta id 1): the shop
 * applies nothing older than its own nightly Rackbeat product sync, and
 * nothing from a failed run. SKUs Rackbeat did not know (rb_available NULL)
 * are left out. Bearer SHOP_FEED_KEY. Read-only, one query.
 */
export async function GET({ request, platform }) {
	const env = platform?.env;
	requireShopKey(request, env);
	if (!env?.DB) error(500, 'Database unavailable');
	const [meta, rows] = /** @type {any[]} */ (await env.DB.batch([
		env.DB.prepare('SELECT last_run, status FROM rb_sync_meta WHERE id = 1'),
		env.DB.prepare(`SELECT upper(trim(sku)) AS sku, rb_available, rb_stock, rb_in_order, rb_purchased
			FROM sales_sheets WHERE trim(sku) != '' AND rb_available IS NOT NULL`)
	]));
	const m = meta.results?.[0] ?? null;
	/** @type {Map<string, any>} one row per SKU (several sheets of a SKU carry the same Rackbeat figures) */
	const bySku = new Map();
	for (const r of rows.results ?? []) bySku.set(r.sku, {
		sku: r.sku,
		available: r.rb_available,
		stock: r.rb_stock,
		in_order: r.rb_in_order,
		purchased: r.rb_purchased
	});
	return json({
		as_of: m?.last_run ?? null,
		status: m?.status ?? null,
		products: [...bySku.values()]
	}, { headers: { 'Cache-Control': 'no-store' } });
}

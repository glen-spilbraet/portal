import { json, error } from '@sveltejs/kit';
import { requireShopKey } from '$lib/server/shopFeedAuth.js';
import { purchasePairs, customerNumbers, purchaseHistory, HISTORY_MONTHS } from '$lib/server/shopPurchases.js';

/**
 * GET /api/shop/purchases — which products each customer bought in the last
 * 12 months, per sales market, for the shop's nightly recommendations sync.
 * Bearer SHOP_FEED_KEY.
 *
 * { since, markets: { Denmark: { <company id>: [SKU, …] }, … },
 *   customers: { <company id>: <Rackbeat customer no> },
 *   history: { since, companies: { <company id>: { <SKU>: [[date, quantity, order number], …] } } } }
 *
 * `history` = every invoiced order of every product in the last 24 months
 * (the shop's product page: "last ordered", list of orders). `customers`
 * covers its companies too.
 */
export async function GET({ request, platform }) {
	const env = platform?.env;
	requireShopKey(request, env);
	if (!env?.SALES_DB || !env.HUBSPOT_TOKEN) error(500, 'Not configured');

	const from = new Date();
	from.setUTCFullYear(from.getUTCFullYear() - 1);
	const since = from.toISOString().slice(0, 10);

	const pairs = await purchasePairs(env.SALES_DB, since);
	/** @type {Record<string, Record<string, string[]>>} */
	const markets = {};
	for (const p of pairs) ((markets[p.market] ??= {})[p.company] ??= []).push(p.sku);
	const back = new Date();
	back.setUTCMonth(back.getUTCMonth() - HISTORY_MONTHS);
	const historySince = back.toISOString().slice(0, 10);
	const history = await purchaseHistory(env.SALES_DB, historySince);

	const companies = [...new Set([...pairs.map((p) => p.company), ...Object.keys(history)])];
	const customers = await customerNumbers(env.HUBSPOT_TOKEN, companies);

	return json({ since, markets, customers, history: { since: historySince, companies: history } }, { headers: { 'Cache-Control': 'no-store' } });
}

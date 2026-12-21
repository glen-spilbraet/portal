/**
 * Who bought what in the last 12 months, for the B2B shop's product
 * recommendations ("other customers also bought", series sorting). The shop
 * fetches this once a night and does the counting itself. Read-only.
 *
 * From the sales mirror (invoiced deals only). A product counts as bought by
 * a company when its quantity over the period is above zero, so a fully
 * credited line does not count. Companies are linked to Rackbeat customer
 * numbers through the HubSpot company property `rackbeat_id`.
 */

const HS = 'https://api.hubapi.com';
/** HubSpot batch read takes up to 100 ids per call. */
const HS_BATCH = 100;

/**
 * @param {import('@cloudflare/workers-types').D1Database} db SALES_DB
 * @param {string} since yyyy-mm-dd, inclusive
 * @returns {Promise<{ market: string, company: string, sku: string }[]>}
 */
export async function purchasePairs(db, since) {
	const rows = await db.prepare(
		`SELECT d.market AS market, li.company_id AS company, UPPER(TRIM(li.sku)) AS sku
		 FROM deal_line_items li JOIN sales_deals d ON d.deal_id = li.deal_id
		 WHERE li.deal_kind = 'closed' AND li.close_date >= ? AND li.sku IS NOT NULL AND TRIM(li.sku) <> ''
		   AND li.company_id IS NOT NULL AND d.market IS NOT NULL
		 GROUP BY d.market, li.company_id, UPPER(TRIM(li.sku))
		 HAVING SUM(li.quantity) > 0`
	).bind(since).all();
	return /** @type {any[]} */ (rows.results ?? []).map((r) => ({ market: String(r.market), company: String(r.company), sku: String(r.sku) }));
}

/** How far back the shop's "your orders of this product" list goes. */
export const HISTORY_MONTHS = 24;

/**
 * Every invoiced order of every product per company since a date, for the
 * shop's product page ("last ordered … · all orders"). One entry per order
 * and product: the units on that order added up, and only when above zero
 * (a credit note is not an order). Read a quarter at a time, so no single
 * answer gets large.
 * @param {import('@cloudflare/workers-types').D1Database} db SALES_DB
 * @param {string} since yyyy-mm-dd, inclusive
 * @param {string} [until] yyyy-mm-dd, inclusive (default today)
 * @returns {Promise<Record<string, Record<string, [string, number, string][]>>>}
 *   company id → SKU (upper case) → [date, quantity, order number], oldest first
 */
export async function purchaseHistory(db, since, until = new Date().toISOString().slice(0, 10)) {
	/** @type {Record<string, Record<string, [string, number, string][]>>} */
	const out = {};
	for (const [from, to] of quarters(since, until)) {
		const rows = await db.prepare(
			`SELECT li.company_id AS company, UPPER(TRIM(li.sku)) AS sku, MIN(li.close_date) AS date, SUM(li.quantity) AS quantity,
			        COALESCE(NULLIF(TRIM(d.rackbeat_id), ''), REPLACE(COALESCE(d.deal_name, ''), '#', '')) AS number
			 FROM deal_line_items li JOIN sales_deals d ON d.deal_id = li.deal_id
			 WHERE li.deal_kind = 'closed' AND li.close_date >= ? AND li.close_date < ? AND li.sku IS NOT NULL AND TRIM(li.sku) <> ''
			   AND li.company_id IS NOT NULL
			 GROUP BY li.company_id, UPPER(TRIM(li.sku)), li.deal_id
			 HAVING SUM(li.quantity) > 0
			 ORDER BY date, li.deal_id`
		).bind(from, to).all();
		for (const r of /** @type {any[]} */ (rows.results ?? [])) {
			((out[String(r.company)] ??= {})[String(r.sku)] ??= []).push([String(r.date).slice(0, 10), Number(r.quantity), String(r.number ?? '')]);
		}
	}
	return out;
}

/**
 * [from, to) date pairs of at most three months covering since … until.
 * @param {string} since yyyy-mm-dd @param {string} until yyyy-mm-dd, inclusive
 * @returns {[string, string][]}
 */
export function quarters(since, until) {
	const end = new Date(`${until}T00:00:00Z`);
	end.setUTCDate(end.getUTCDate() + 1);
	/** @type {[string, string][]} */
	const out = [];
	let from = new Date(`${since}T00:00:00Z`);
	while (from < end) {
		const to = new Date(from);
		to.setUTCMonth(to.getUTCMonth() + 3);
		const stop = to < end ? to : end;
		out.push([from.toISOString().slice(0, 10), stop.toISOString().slice(0, 10)]);
		from = stop;
	}
	return out;
}

/**
 * Rackbeat customer number(s) per HubSpot company id, for those that have one.
 * @param {string} token HubSpot token
 * @param {string[]} companyIds
 * @returns {Promise<Record<string, number>>}
 */
export async function customerNumbers(token, companyIds) {
	/** @type {Record<string, number>} */
	const out = {};
	for (let i = 0; i < companyIds.length; i += HS_BATCH) {
		const inputs = companyIds.slice(i, i + HS_BATCH).map((id) => ({ id }));
		const data = await hsPost(token, '/crm/v3/objects/companies/batch/read', { properties: ['rackbeat_id'], inputs });
		for (const r of data.results ?? []) {
			const n = String(r.properties?.rackbeat_id ?? '').trim();
			if (/^\d+$/.test(n)) out[String(r.id)] = Number(n);
		}
	}
	return out;
}

/** POST to HubSpot, waiting and retrying once on its rate limit. @param {string} token @param {string} path @param {unknown} body */
async function hsPost(token, path, body, retry = true) {
	const res = await fetch(`${HS}${path}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(20_000)
	});
	if (res.status === 429 && retry) {
		await new Promise((r) => setTimeout(r, 1_500));
		return hsPost(token, path, body, false);
	}
	if (!res.ok) throw new Error(`HubSpot ${res.status} on ${path}`);
	return res.json();
}

/**
 * Sales Stats queries against the SALES_DB (sales_deals mirror).
 *
 * All amounts are `amount_dkk` (HubSpot's amount_in_home_currency, in DKK).
 * Deals are organised by `close_date` (YYYY-MM-DD).
 */

// Credit notes = deals whose rackbeat_id starts with "CN-". Written as a range
// (not LIKE 'CN-%', which is case-insensitive and can't use an index) so it
// uses idx_sales_deals_rackbeat (migration 0108). '.' is the next ASCII char after '-'.
const CN_RANGE = "(rackbeat_id >= 'CN-' AND rackbeat_id < 'CN.')";

const MARKETS = ['Denmark', 'Sweden', 'Norway', 'International'];

/**
 * Build the shared WHERE clause for a date window + optional filters.
 * filters: { ownerEmail?, levels?[], groups?[], countries?[] }
 */
function buildWhere(startIncl, endExcl, filters = {}) {
	const where = ['close_date >= ?', 'close_date < ?'];
	const binds = [startIncl, endExcl];
	if (filters.creditNotes) where.push(CN_RANGE); // scope to credit notes
	if (filters.ownerEmail) {
		where.push('owner_email = ?');
		binds.push(filters.ownerEmail);
	}
	for (const [col, key] of [
		['customer_level', 'levels'],
		['customer_group', 'groups'],
		['country', 'countries'],
	]) {
		const vals = filters[key];
		if (vals && vals.length) {
			where.push(`${col} IN (${vals.map(() => '?').join(',')})`);
			binds.push(...vals);
		}
	}
	return { clause: where.join(' AND '), binds };
}

/**
 * Revenue + deal count per market for a half-open window [startIncl, endExcl).
 * @param {App.Platform['env']['SALES_DB']} db
 */
export async function getMarketTotals(db, startIncl, endExcl, filters = {}) {
	const { clause, binds } = buildWhere(startIncl, endExcl, filters);
	const rows = await db
		.prepare(
			`SELECT market, COUNT(*) AS deals, COALESCE(SUM(amount_dkk), 0) AS dkk
			 FROM sales_deals WHERE ${clause} GROUP BY market`
		)
		.bind(...binds)
		.all();

	const byMarket = {};
	for (const m of MARKETS) byMarket[m] = { dkk: 0, deals: 0 };
	let total = { dkk: 0, deals: 0 };
	for (const r of rows.results ?? []) {
		const m = MARKETS.includes(r.market) ? r.market : 'International';
		byMarket[m].dkk += r.dkk;
		byMarket[m].deals += r.deals;
		total.dkk += r.dkk;
		total.deals += r.deals;
	}
	return { total, byMarket };
}

/**
 * Publisher grouping expression for a report view.
 *   'mapped' → the stored (override→prefix→code) publisher value.
 *   'sku'    → pure SKU-prefix model: prefix map, else the raw prefix code.
 * @param {string} mode  'sku' | 'mapped'
 * @param {string} a  table alias prefix, e.g. 'li.' or '' (no alias)
 */
function pubExpr(mode, a = '') {
	return mode === 'mapped'
		? `${a}publisher`
		: `COALESCE((SELECT pp.publisher FROM publisher_prefix pp WHERE pp.prefix = ${a}sku_prefix), ${a}sku_prefix)`;
}

/**
 * Index-friendly filter for ONE publisher. Same meaning as `pubExpr(mode) = ?`,
 * but the SKU view is turned into the publisher's concrete prefixes first
 * (the prefixes mapped to it, plus its own name when that is an unmapped raw
 * prefix), so `sku_prefix IN (…)` can use idx_dli_kind_prefix_close instead of
 * computing every line's publisher (a full scan of all closed lines per query).
 * @returns {Promise<{ sql: string, binds: string[] }>}
 */
async function pubFilter(db, mode, publisher, a = '') {
	if (mode === 'mapped') return { sql: `${a}publisher = ?`, binds: [publisher] };
	const [mapped, own] = await Promise.all([
		db.prepare('SELECT prefix FROM publisher_prefix WHERE publisher = ?').bind(publisher).all(),
		db.prepare('SELECT 1 AS x FROM publisher_prefix WHERE prefix = ?').bind(publisher).first(),
	]);
	const prefixes = [...new Set([...(mapped.results ?? []).map((r) => String(r.prefix)), ...(own ? [] : [publisher])])];
	return { sql: `${a}sku_prefix IN (${prefixes.map(() => '?').join(',')})`, binds: prefixes };
}

/** Earliest start / latest end across the three windows (bounds the scan; the CASEs pick the window). */
const windowBounds = ({ y0, y1, y2 }) => [[y0.start, y1.start, y2.start].sort()[0], [y0.end, y1.end, y2.end].sort().at(-1)];

/**
 * Publisher breakdown from line items across three same-shaped windows
 * (oldest→newest). Groups closed line items by the chosen publisher view; index
 * is YoY (y2 vs y1). Company-wide (Product view is not owner-scoped).
 * @param {'sku'|'mapped'} mode
 */
export async function getPublisherBreakdown(db, windows, mode = 'sku') {
	const { y0, y1, y2 } = windows;
	const [from, to] = windowBounds(windows);
	// Group by the stored column (prefix or mapped publisher) — no per-line
	// lookup — within the windows only; the SKU view maps prefix → publisher here.
	const col = mode === 'mapped' ? 'publisher' : 'sku_prefix';
	const [res, pfx] = await Promise.all([
		db.prepare(
			`SELECT ${col} AS k,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items WHERE deal_kind = 'closed' AND close_date >= ? AND close_date < ? GROUP BY k`
		).bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, from, to).all(),
		mode === 'mapped' ? Promise.resolve({ results: [] }) : db.prepare('SELECT prefix, publisher FROM publisher_prefix').all(),
	]);
	const pmap = new Map((pfx.results ?? []).map((r) => [String(r.prefix), r.publisher]));
	/** @type {Map<string, any>} */
	const agg = new Map();
	for (const r of /** @type {any[]} */ (res.results ?? [])) {
		const key = (mode === 'mapped' ? r.k : (r.k == null ? null : pmap.get(String(r.k)) ?? r.k)) ?? '—';
		const g = agg.get(key) ?? { key, label: key, rev0: 0, rev1: 0, rev2: 0 };
		g.rev0 += r.rev0 || 0; g.rev1 += r.rev1 || 0; g.rev2 += r.rev2 || 0;
		agg.set(key, g);
	}
	return [...agg.values()]
		.filter((r) => r.rev0 || r.rev1 || r.rev2)
		.map((r) => ({
			key: r.key, label: r.label ?? r.key,
			rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0,
			index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null,
		}))
		.sort((a, b) => b.rev2 - a.rev2);
}

/** Market totals (DKK) for ONE publisher over a window. Joins line items → deals for market. */
export async function getPublisherMarketTotals(db, startIncl, endExcl, publisher, mode = 'sku') {
	const f = await pubFilter(db, mode, publisher, 'li.');
	const rows = await db
		.prepare(
			`SELECT d.market AS market, COALESCE(SUM(li.amount_dkk), 0) AS dkk
			 FROM deal_line_items li JOIN sales_deals d ON d.deal_id = li.deal_id
			 WHERE li.deal_kind = 'closed' AND ${f.sql} AND li.close_date >= ? AND li.close_date < ?
			 GROUP BY d.market`
		)
		.bind(...f.binds, startIncl, endExcl)
		.all();
	const byMarket = {};
	for (const m of MARKETS) byMarket[m] = { dkk: 0 };
	let total = 0;
	for (const r of rows.results ?? []) {
		const m = MARKETS.includes(r.market) ? r.market : 'International';
		byMarket[m].dkk += r.dkk;
		total += r.dkk;
	}
	return { total: { dkk: total }, byMarket };
}

/** Monthly DKK for ONE publisher in a year (12-element array). */
export async function getPublisherMonthly(db, year, publisher, mode = 'sku') {
	const f = await pubFilter(db, mode, publisher);
	const rows = await db
		.prepare(
			`SELECT CAST(strftime('%m', close_date) AS INTEGER) AS m, COALESCE(SUM(amount_dkk), 0) AS rev
			 FROM deal_line_items WHERE deal_kind = 'closed' AND ${f.sql} AND close_date >= ? AND close_date < ? GROUP BY m`
		)
		.bind(...f.binds, `${year}-01-01`, `${year + 1}-01-01`)
		.all();
	const months = Array(12).fill(0);
	for (const r of rows.results ?? []) if (r.m >= 1 && r.m <= 12) months[r.m - 1] = r.rev || 0;
	return months;
}

/** Per-customer 3-window breakdown for ONE publisher (company name + owner via deals). */
export async function getPublisherCustomers(db, windows, publisher, mode = 'sku') {
	const { y0, y1, y2 } = windows;
	const f = await pubFilter(db, mode, publisher, 'li.');
	const [from, to] = windowBounds(windows);
	const rows = await db
		.prepare(
			`SELECT li.company_id AS key, MAX(d.company_name) AS name, MAX(d.owner_name) AS owner,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items li JOIN sales_deals d ON d.deal_id = li.deal_id
			 WHERE li.deal_kind = 'closed' AND ${f.sql} AND li.close_date >= ? AND li.close_date < ? GROUP BY li.company_id`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, ...f.binds, from, to)
		.all();
	return (rows.results ?? [])
		.map((r) => ({ key: r.key, name: r.name ?? '(No company)', owner: r.owner, rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0, index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null }))
		.sort((a, b) => b.rev2 - a.rev2);
}

/** Per-product (SKU) 3-window breakdown for ONE publisher. */
export async function getPublisherProducts(db, windows, publisher, mode = 'sku') {
	const { y0, y1, y2 } = windows;
	const f = await pubFilter(db, mode, publisher);
	const [from, to] = windowBounds(windows);
	const rows = await db
		.prepare(
			`SELECT sku AS key, MAX(name) AS name,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items WHERE deal_kind = 'closed' AND ${f.sql} AND close_date >= ? AND close_date < ? AND sku IS NOT NULL GROUP BY sku`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, ...f.binds, from, to)
		.all();
	return (rows.results ?? [])
		.map((r) => ({ key: r.key, sku: r.key, name: r.name, rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0, index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null }))
		.sort((a, b) => b.rev2 - a.rev2);
}

// ─── Customer detail (ONE company_id across all its closed line items) ───────
// Admin-only /customer/[id] page: top figures + monthly chart, then breakdowns
// by product, publisher (SKU view / mapped view) and series — the mirror image
// of the publisher-detail page, scoped to a single customer instead.

/** Basic info (name / owner / country / level / group) for ONE customer. */
export async function getCustomerInfo(db, companyId) {
	const row = await db
		.prepare(
			`SELECT COALESCE(company_name, '(No company)') AS name, MAX(owner_name) AS owner,
			        MAX(country) AS country, MAX(customer_level) AS level, MAX(customer_group) AS grp
			 FROM sales_deals WHERE company_id = ?`
		)
		.bind(companyId)
		.first();
	return row && row.name !== null
		? { name: row.name, owner: row.owner, country: row.country, level: row.level, group: row.grp }
		: null;
}

/** Market totals (DKK) for ONE customer over a window (line items → deals for market). */
export async function getCustomerMarketTotals(db, startIncl, endExcl, companyId) {
	const rows = await db
		.prepare(
			`SELECT d.market AS market, COALESCE(SUM(li.amount_dkk), 0) AS dkk
			 FROM deal_line_items li INDEXED BY idx_dli_company JOIN sales_deals d ON d.deal_id = li.deal_id
			 WHERE li.deal_kind = 'closed' AND li.company_id = ? AND li.close_date >= ? AND li.close_date < ?
			 GROUP BY d.market`
		)
		.bind(companyId, startIncl, endExcl)
		.all();
	const byMarket = {};
	for (const m of MARKETS) byMarket[m] = { dkk: 0 };
	let total = 0;
	for (const r of rows.results ?? []) {
		const m = MARKETS.includes(r.market) ? r.market : 'International';
		byMarket[m].dkk += r.dkk;
		total += r.dkk;
	}
	return { total: { dkk: total }, byMarket };
}

/** Monthly DKK for ONE customer in a year (12-element array). */
export async function getCustomerMonthly(db, year, companyId) {
	const rows = await db
		.prepare(
			`SELECT CAST(strftime('%m', close_date) AS INTEGER) AS m, COALESCE(SUM(amount_dkk), 0) AS rev
			 FROM deal_line_items INDEXED BY idx_dli_company WHERE deal_kind = 'closed' AND company_id = ? AND close_date >= ? AND close_date < ? GROUP BY m`
		)
		.bind(companyId, `${year}-01-01`, `${year + 1}-01-01`)
		.all();
	const months = Array(12).fill(0);
	for (const r of rows.results ?? []) if (r.m >= 1 && r.m <= 12) months[r.m - 1] = r.rev || 0;
	return months;
}

/** Per-product (SKU) 3-window breakdown for ONE customer. */
export async function getCustomerProducts(db, windows, companyId) {
	const { y0, y1, y2 } = windows;
	const rows = await db
		.prepare(
			`SELECT sku AS key, MAX(name) AS name,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items INDEXED BY idx_dli_company WHERE deal_kind = 'closed' AND company_id = ? AND sku IS NOT NULL GROUP BY sku`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, companyId)
		.all();
	return (rows.results ?? [])
		.map((r) => ({ key: r.key, sku: r.key, name: r.name, rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0, index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null }))
		.sort((a, b) => b.rev2 - a.rev2);
}

/** Per-publisher 3-window breakdown for ONE customer (sku or mapped view). */
export async function getCustomerPublishers(db, windows, companyId, mode = 'sku') {
	const { y0, y1, y2 } = windows;
	const key = pubExpr(mode);
	const rows = await db
		.prepare(
			`SELECT COALESCE(${key}, '—') AS key, COALESCE(${key}, '—') AS label,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items INDEXED BY idx_dli_company WHERE deal_kind = 'closed' AND company_id = ? GROUP BY key`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, companyId)
		.all();
	return (rows.results ?? [])
		.map((r) => ({ key: r.key, label: r.label ?? r.key, rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0, index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null }))
		.sort((a, b) => b.rev2 - a.rev2);
}

/** Per-series 3-window breakdown for ONE customer (mapped view) + "Everything else". */
export async function getCustomerSeries(db, windows, companyId) {
	const { y0, y1, y2 } = windows;
	const rows = await db
		.prepare(
			`SELECT li.series_id AS key, (SELECT name FROM series WHERE id = li.series_id) AS label,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items li WHERE li.deal_kind = 'closed' AND li.company_id = ? GROUP BY li.series_id`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, companyId)
		.all();
	return (rows.results ?? [])
		.map((r) => ({
			key: r.key ?? null,
			label: r.key ? (r.label ?? '—') : 'Everything else',
			isRest: !r.key,
			rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0,
			index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null,
		}))
		.sort((a, b) => (a.isRest ? 1 : 0) - (b.isRest ? 1 : 0) || b.rev2 - a.rev2);
}

// ─── Series (sub-groups of a mapped publisher) ──────────────────────────────
// Series live only in the MAPPED view: a line's series_id is set only when the
// series' publisher matches the line's stored (mapped) publisher.

/**
 * Series breakdown within ONE publisher across the three windows: a row per
 * series plus an "Everything else" row (series_id NULL), with YoY index. Used by
 * the mapped /product expansion and the publisher-detail Series table.
 */
export async function getSeriesBreakdown(db, windows, publisher) {
	const { y0, y1, y2 } = windows;
	const rows = await db
		.prepare(
			`SELECT li.series_id AS key, (SELECT name FROM series WHERE id = li.series_id) AS label,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items li WHERE li.deal_kind = 'closed' AND li.publisher = ? AND li.close_date >= ? AND li.close_date < ? GROUP BY li.series_id`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, publisher, ...windowBounds(windows))
		.all();
	return (rows.results ?? [])
		.map((r) => ({
			key: r.key ?? null,
			label: r.key ? (r.label ?? '—') : 'Everything else',
			isRest: !r.key,
			rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0,
			index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null,
		}))
		.sort((a, b) => (a.isRest ? 1 : 0) - (b.isRest ? 1 : 0) || b.rev2 - a.rev2);
}

/**
 * Series children for ALL publishers that have series, in one query — each
 * publisher → [series rows + "Everything else"], for the expandable /product
 * list (mapped view). Keyed by publisher name (matches the breakdown row key).
 */
export async function getSeriesChildrenByPublisher(db, windows) {
	const { y0, y1, y2 } = windows;
	const rows = await db
		.prepare(
			`SELECT li.publisher AS publisher, li.series_id AS sid,
			        (SELECT name FROM series WHERE id = li.series_id) AS label,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items li
			 WHERE li.deal_kind = 'closed' AND li.publisher IN (SELECT DISTINCT publisher FROM series)
			   AND li.close_date >= ? AND li.close_date < ?
			 GROUP BY li.publisher, li.series_id`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, ...windowBounds(windows))
		.all();
	const out = {};
	for (const r of rows.results ?? []) {
		(out[r.publisher] ??= []).push({
			key: r.sid ?? `${r.publisher}::rest`, // unique row key for {#each}
			publisher: r.publisher,
			seriesId: r.sid ?? null,
			label: r.sid ? (r.label ?? '—') : 'Everything else',
			isRest: !r.sid,
			rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0,
			index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null,
		});
	}
	for (const p of Object.keys(out)) out[p].sort((a, b) => (a.isRest ? 1 : 0) - (b.isRest ? 1 : 0) || b.rev2 - a.rev2);
	return out;
}

/**
 * Flat leaderboard of EVERY series across all publishers (the "Mapped series"
 * view): publisher + series name + 3 windows + YoY index. Only series with sales.
 */
export async function getAllSeriesBreakdown(db, windows) {
	const { y0, y1, y2 } = windows;
	const rows = await db
		.prepare(
			`SELECT li.series_id AS key, s.publisher AS publisher, s.name AS label,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev2
			 FROM series s CROSS JOIN deal_line_items li ON li.series_id = s.id -- CROSS JOIN: series first, then each series' lines by index
			 WHERE li.deal_kind = 'closed' AND li.close_date >= ? AND li.close_date < ? GROUP BY li.series_id`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, ...windowBounds(windows))
		.all();
	return (rows.results ?? [])
		.map((r) => ({
			key: r.key, seriesId: r.key, publisher: r.publisher, label: r.label,
			rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0,
			index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null,
		}))
		.sort((a, b) => b.rev2 - a.rev2);
}

/** Market totals (DKK) for ONE series over a window. */
export async function getSeriesMarketTotals(db, startIncl, endExcl, seriesId) {
	const rows = await db
		.prepare(
			`SELECT d.market AS market, COALESCE(SUM(li.amount_dkk), 0) AS dkk
			 FROM deal_line_items li JOIN sales_deals d ON d.deal_id = li.deal_id
			 WHERE li.deal_kind = 'closed' AND li.series_id = ? AND li.close_date >= ? AND li.close_date < ?
			 GROUP BY d.market`
		)
		.bind(seriesId, startIncl, endExcl)
		.all();
	const byMarket = {};
	for (const m of MARKETS) byMarket[m] = { dkk: 0 };
	let total = 0;
	for (const r of rows.results ?? []) {
		const m = MARKETS.includes(r.market) ? r.market : 'International';
		byMarket[m].dkk += r.dkk;
		total += r.dkk;
	}
	return { total: { dkk: total }, byMarket };
}

/** Monthly DKK for ONE series in a year (12-element array). */
export async function getSeriesMonthly(db, year, seriesId) {
	const rows = await db
		.prepare(
			`SELECT CAST(strftime('%m', close_date) AS INTEGER) AS m, COALESCE(SUM(amount_dkk), 0) AS rev
			 FROM deal_line_items WHERE deal_kind = 'closed' AND series_id = ? AND close_date >= ? AND close_date < ? GROUP BY m`
		)
		.bind(seriesId, `${year}-01-01`, `${year + 1}-01-01`)
		.all();
	const months = Array(12).fill(0);
	for (const r of rows.results ?? []) if (r.m >= 1 && r.m <= 12) months[r.m - 1] = r.rev || 0;
	return months;
}

/** Per-customer 3-window breakdown for ONE series. */
export async function getSeriesCustomers(db, windows, seriesId) {
	const { y0, y1, y2 } = windows;
	const rows = await db
		.prepare(
			`SELECT li.company_id AS key, MAX(d.company_name) AS name, MAX(d.owner_name) AS owner,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN li.close_date >= ? AND li.close_date < ? THEN li.amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items li JOIN sales_deals d ON d.deal_id = li.deal_id
			 WHERE li.deal_kind = 'closed' AND li.series_id = ? AND li.close_date >= ? AND li.close_date < ? GROUP BY li.company_id`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, seriesId, ...windowBounds(windows))
		.all();
	return (rows.results ?? [])
		.map((r) => ({ key: r.key, name: r.name ?? '(No company)', owner: r.owner, rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0, index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null }))
		.sort((a, b) => b.rev2 - a.rev2);
}

/** Per-product (SKU) 3-window breakdown for ONE series. */
export async function getSeriesProducts(db, windows, seriesId) {
	const { y0, y1, y2 } = windows;
	const rows = await db
		.prepare(
			`SELECT sku AS key, MAX(name) AS name,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev2
			 FROM deal_line_items WHERE deal_kind = 'closed' AND series_id = ? AND close_date >= ? AND close_date < ? AND sku IS NOT NULL GROUP BY sku`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, seriesId, ...windowBounds(windows))
		.all();
	return (rows.results ?? [])
		.map((r) => ({ key: r.key, sku: r.key, name: r.name, rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0, index: r.rev1 > 0 ? Math.round((r.rev2 / r.rev1) * 100) : null }))
		.sort((a, b) => b.rev2 - a.rev2);
}

/**
 * Revenue per calendar month (Jan–Dec) for a given year, honouring the filter
 * bar + owner scoping (buildWhere) but NOT any picked date range. Returns a
 * 12-element array of DKK totals (index 0 = January).
 */
export async function getMonthlyTotals(db, year, filters = {}) {
	const { clause, binds } = buildWhere(`${year}-01-01`, `${year + 1}-01-01`, filters);
	const rows = await db
		.prepare(
			`SELECT CAST(strftime('%m', close_date) AS INTEGER) AS m, COALESCE(SUM(amount_dkk), 0) AS rev
			 FROM sales_deals WHERE ${clause} GROUP BY m`
		)
		.bind(...binds)
		.all();
	const months = Array(12).fill(0);
	for (const r of rows.results ?? []) {
		if (r.m >= 1 && r.m <= 12) months[r.m - 1] = r.rev || 0;
	}
	return months;
}

/**
 * Revenue per company for a half-open window [startIncl, endExcl).
 * @param {App.Platform['env']['SALES_DB']} db
 */
export async function getCompanyTotals(db, startIncl, endExcl, filters = {}) {
	const { clause, binds } = buildWhere(startIncl, endExcl, filters);
	const rows = await db
		.prepare(
			`SELECT COALESCE(company_id, 'none') AS cid,
			        COALESCE(company_name, '(No company)') AS name,
			        MAX(owner_name) AS owner_name,
			        COALESCE(SUM(amount_dkk), 0) AS revenue,
			        COUNT(*) AS deals
			 FROM sales_deals WHERE ${clause} GROUP BY cid`
		)
		.bind(...binds)
		.all();
	return rows.results ?? [];
}

/**
 * Revenue + deals grouped by a dimension column (country / customer_group /
 * customer_level / owner_email), with the current window and the same window a
 * year earlier (for YoY) in one pass. Filter-aware. Every distinct value that
 * exists in the data appears (0 when idle in the selected window).
 * @param {App.Platform['env']['SALES_DB']} db
 */
/**
 * Breakdown of a dimension across three same-shaped windows (oldest→newest):
 * y0 = two periods ago, y1 = one period ago, y2 = the selected period. Index is
 * YoY (y2 vs y1). Windows are passed in already shifted, so a year-crossing
 * range just shifts cleanly. Filters (owner/level/group/country) apply.
 */
export async function getDimensionBreakdown(db, windows, col, filters = {}) {
	const { y0, y1, y2 } = windows;
	const where = [];
	const binds = [];
	if (filters.creditNotes) where.push(CN_RANGE);
	if (filters.ownerEmail) { where.push('owner_email = ?'); binds.push(filters.ownerEmail); }
	for (const [c, key] of [['customer_level', 'levels'], ['customer_group', 'groups'], ['country', 'countries']]) {
		const vals = filters[key];
		if (vals && vals.length) { where.push(`${c} IN (${vals.map(() => '?').join(',')})`); binds.push(...vals); }
	}
	const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
	const label = col === 'owner_email' ? 'MAX(owner_name)' : `COALESCE(${col}, '—')`;
	const rows = await db
		.prepare(
			`SELECT COALESCE(${col}, '—') AS key, ${label} AS label,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev2
			 FROM sales_deals ${clause} GROUP BY key`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end, ...binds)
		.all();
	return (rows.results ?? [])
		.map((r) => ({
			key: r.key,
			label: r.label ?? r.key,
			rev0: r.rev0 || 0,
			rev1: r.rev1 || 0,
			rev2: r.rev2 || 0,
			index: r.rev1 ? Math.round((r.rev2 / r.rev1) * 100) : null, // non-zero base (handles negative credit sums)
		}))
		.sort((a, b) => b.rev2 - a.rev2);
}

/**
 * Credit-note breakdown at LINE-ITEM level (for the Publisher / Product
 * dimensions), across three windows. dim = 'publisher' (SKU-prefix model) or
 * 'product' (SKU). Scoped to credit-note deals (rackbeat_id starting "CN-").
 * Reads only the credit-note deals' lines (deals first via idx_sales_deals_rackbeat
 * + idx_dli_deal) within the three windows — not every sales line in history.
 */
export async function getCreditLineDimension(db, windows, dim) {
	const { y0, y1, y2 } = windows;
	const isPub = dim === 'publisher';
	const keyExpr = isPub ? pubExpr('sku', 'li.') : 'li.sku';
	const nameExpr = isPub ? pubExpr('sku', 'li.') : 'li.name';
	// Materialise the computed key per row in an inner query, THEN group — grouping
	// directly on a correlated-subquery alias splits rows that share a publisher.
	const rows = await db
		.prepare(
			`SELECT kv AS key, MAX(nm) AS label,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev0,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev1,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS rev2
			 FROM (
			   SELECT ${keyExpr} AS kv, ${nameExpr} AS nm, li.close_date AS close_date, li.amount_dkk AS amount_dkk
			   FROM sales_deals d CROSS JOIN deal_line_items li INDEXED BY idx_dli_deal ON li.deal_id = d.deal_id -- deals first (CROSS JOIN) + each deal's lines by deal_id (INDEXED BY: the planner otherwise picks idx_dli_kind_close and scans every closed line per credit note → DB CPU reset)
			   WHERE (d.rackbeat_id >= 'CN-' AND d.rackbeat_id < 'CN.')
			     AND li.deal_kind = 'closed' AND li.sku IS NOT NULL AND li.sku != ''
			     AND li.close_date >= ? AND li.close_date < ?
			 ) GROUP BY kv`
		)
		.bind(y0.start, y0.end, y1.start, y1.end, y2.start, y2.end,
			[y0.start, y1.start, y2.start].sort()[0], [y0.end, y1.end, y2.end].sort().at(-1))
		.all();
	return (rows.results ?? [])
		.map((r) => ({
			key: r.key, ...(isPub ? {} : { sku: r.key, name: r.label }), label: r.label ?? r.key,
			rev0: r.rev0 || 0, rev1: r.rev1 || 0, rev2: r.rev2 || 0,
			index: r.rev1 ? Math.round((r.rev2 / r.rev1) * 100) : null,
		}))
		.sort((a, b) => a.rev2 - b.rev2); // most-negative (biggest credit) first
}

/**
 * Every known company (all-time), regardless of the selected date range, so
 * the Companies table can show customers with zero revenue in the window.
 * Honours the same filters (level/group/country/owner) but ignores dates.
 * @param {App.Platform['env']['SALES_DB']} db
 */
export async function getCompanyUniverse(db, filters = {}) {
	const where = [];
	const binds = [];
	if (filters.ownerEmail) {
		where.push('owner_email = ?');
		binds.push(filters.ownerEmail);
	}
	for (const [col, key] of [
		['customer_level', 'levels'],
		['customer_group', 'groups'],
		['country', 'countries'],
	]) {
		const vals = filters[key];
		if (vals && vals.length) {
			where.push(`${col} IN (${vals.map(() => '?').join(',')})`);
			binds.push(...vals);
		}
	}
	const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
	const rows = await db
		.prepare(
			`SELECT COALESCE(company_id, 'none') AS cid,
			        COALESCE(company_name, '(No company)') AS name,
			        MAX(owner_name) AS owner_name,
			        MAX(company_rackbeat_id) AS rackbeat_id
			 FROM sales_deals ${clause} GROUP BY cid`
		)
		.bind(...binds)
		.all();
	return rows.results ?? [];
}

/**
 * Distinct values for the filter bar (Customer Level / Group / Country).
 * Scoped to an owner when provided (so reps only see their own domain).
 */
export async function getFilterOptions(db, ownerEmail = null) {
	async function distinct(col) {
		const where = [`${col} IS NOT NULL`, `${col} != ''`];
		const binds = [];
		if (ownerEmail) {
			where.push('owner_email = ?');
			binds.push(ownerEmail);
		}
		const rows = await db
			.prepare(`SELECT DISTINCT ${col} AS v FROM sales_deals WHERE ${where.join(' AND ')} ORDER BY ${col}`)
			.bind(...binds)
			.all();
		return (rows.results ?? []).map((r) => r.v);
	}
	const [levels, groups, countries] = await Promise.all([
		distinct('customer_level'),
		distinct('customer_group'),
		distinct('country'),
	]);
	return { levels, groups, countries };
}

/** Distinct owners (company owners) for the admin owner filter. */
export async function getReps(db) {
	const rows = await db
		.prepare(
			`SELECT owner_email AS email, MAX(owner_name) AS name
			 FROM sales_deals
			 WHERE owner_email IS NOT NULL AND owner_email != ''
			 GROUP BY owner_email ORDER BY name`
		)
		.all();
	return rows.results ?? [];
}

/**
 * Per-company revenue + order counts for the selected window and the same
 * window last year, plus the all-time last order date. Filter-aware (no date
 * in the filter — the windows live in the CASE expressions). Only companies
 * with prior-year history are returned. Customers barred in Rackbeat
 * (rb_barred_customers, mirrored hourly by the worker) are left out.
 * @param {App.Platform['env']['SALES_DB']} db
 */
export async function getAttentionData(db, cur, prior, filters = {}) {
	const where = ['(company_rackbeat_id IS NULL OR company_rackbeat_id NOT IN (SELECT customer_number FROM rb_barred_customers))'];
	const binds = [];
	if (filters.ownerEmail) {
		where.push('owner_email = ?');
		binds.push(filters.ownerEmail);
	}
	for (const [col, key] of [
		['customer_level', 'levels'],
		['customer_group', 'groups'],
		['country', 'countries'],
	]) {
		const vals = filters[key];
		if (vals && vals.length) {
			where.push(`${col} IN (${vals.map(() => '?').join(',')})`);
			binds.push(...vals);
		}
	}
	const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
	const dateBinds = [cur.start, cur.end, cur.start, cur.end, prior.start, prior.end, prior.start, prior.end];
	const rows = await db
		.prepare(
			`SELECT COALESCE(company_id, 'none') AS cid,
			        COALESCE(company_name, '(No company)') AS name,
			        MAX(owner_name) AS owner,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS cur_rev,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN 1 ELSE 0 END) AS cur_ord,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN amount_dkk ELSE 0 END) AS prior_rev,
			        SUM(CASE WHEN close_date >= ? AND close_date < ? THEN 1 ELSE 0 END) AS prior_ord,
			        MAX(close_date) AS last_order,
			        MAX(last_contacted) AS last_contacted
			 FROM sales_deals ${clause}
			 GROUP BY cid HAVING prior_rev > 0`
		)
		.bind(...dateBinds, ...binds)
		.all();
	return rows.results ?? [];
}

/**
 * Score "customers needing attention" (0–100), money-led:
 *   amount behind 55 (vs the largest gap in the set) · recency 20 · fewer
 *   orders 15 · lower AOV 10. Amount behind dominates so big shortfalls always
 *   outrank small dead accounts. Candidates = companies behind on revenue this
 *   window. Recency uses the true last order date vs `todayStr`.
 */
export function scoreAttention(rows, todayStr) {
	const today = Date.parse(todayStr + 'T00:00:00Z');
	const cand = rows.filter((r) => r.prior_rev > 0 && r.prior_rev > r.cur_rev);
	const gapRef = Math.max(...cand.map((r) => r.prior_rev - r.cur_rev), 1);

	return cand
		.map((r) => {
			const krBehind = r.prior_rev - r.cur_rev;
			const daysSince = r.last_order
				? Math.floor((today - Date.parse(r.last_order + 'T00:00:00Z')) / 86400000)
				: null;
			const freqDrop = r.prior_ord > 0 ? Math.max(0, (r.prior_ord - r.cur_ord) / r.prior_ord) : 0;
			const aovCur = r.cur_ord > 0 ? r.cur_rev / r.cur_ord : 0;
			const aovPrior = r.prior_ord > 0 ? r.prior_rev / r.prior_ord : 0;
			const aovDrop = r.cur_ord > 0 && aovPrior > 0 ? Math.max(0, (aovPrior - aovCur) / aovPrior) : 0;

			const gapPts = Math.min(55, (55 * krBehind) / gapRef);
			const recPts = daysSince != null && daysSince > 15 ? Math.min(20, ((daysSince - 15) / 60) * 20) : 0;
			const ordPts = Math.min(15, freqDrop * 15);
			const aovPts = Math.min(10, aovDrop * 10);
			const score = Math.round(gapPts + recPts + ordPts + aovPts);

			return {
				cid: r.cid,
				name: r.name,
				owner: r.owner,
				lastContacted: r.last_contacted ?? null,
				krBehind,
				index: r.prior_rev > 0 ? Math.round((r.cur_rev / r.prior_rev) * 100) : null,
				yoyPct: r.prior_rev > 0 ? Math.round((r.cur_rev / r.prior_rev - 1) * 100) : null,
				daysSince,
				freqDropPct: Math.round(freqDrop * 100),
				aovDropPct: Math.round(aovDrop * 100),
				score,
			};
		})
		.sort((a, b) => b.score - a.score);
}

// ── Attention snooze / dismiss ──────────────────────────────────────────────

/** Active hides visible to `userEmail`: global dismisses + that user's own. */
export async function getActiveHides(db, userEmail, todayStr) {
	const rows = await db
		.prepare(
			`SELECT company_id, scope, until_date FROM attention_hides
			 WHERE (until_date IS NULL OR until_date > ?)
			   AND (scope = 'global' OR (scope = 'user' AND user_email = ?))`
		)
		.bind(todayStr, userEmail)
		.all();
	return rows.results ?? [];
}

/** Upsert a hide (snooze = untilDate set; dismiss = untilDate null). */
export async function addHide(db, { scope, userEmail, createdBy, companyId, untilDate }) {
	await db
		.prepare(
			`INSERT INTO attention_hides (id, scope, user_email, created_by, company_id, until_date)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(scope, user_email, company_id)
			 DO UPDATE SET until_date = excluded.until_date, created_by = excluded.created_by, created_at = unixepoch()`
		)
		.bind(crypto.randomUUID(), scope, userEmail, createdBy ?? null, companyId, untilDate ?? null)
		.run();
}

/** Remove the viewing user's own hide for a company; admins also clear global. */
export async function removeHide(db, { companyId, userEmail, isAdmin }) {
	await db
		.prepare(`DELETE FROM attention_hides WHERE company_id = ? AND scope = 'user' AND user_email = ?`)
		.bind(companyId, userEmail)
		.run();
	if (isAdmin) {
		await db.prepare(`DELETE FROM attention_hides WHERE company_id = ? AND scope = 'global'`).bind(companyId).run();
	}
}

/** Latest sync metadata (for a "data as of …" line). */
export async function getSyncMeta(db) {
	return db.prepare('SELECT last_run, status, deal_count FROM sales_sync_meta WHERE id = 1').first();
}

export { MARKETS };

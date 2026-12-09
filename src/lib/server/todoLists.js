/**
 * Sheets → Todo Lists (edit access): named lists of products (sheet SKUs) to
 * check for content. Lists + items live in the app DB (per environment, like
 * the sheets); category counts come from SALES_DB (product_category), and the
 * publisher / series used by the quick import from SALES_DB too — D1 can't
 * join across the two, so those are looked up and merged in JS.
 */

/** @typedef {import('@cloudflare/workers-types').D1Database} D1 */

import { LANGS, sheetName, sheetNames } from '$lib/languages.js';
import { loadMarketResolver } from '$lib/server/sheetTexts.js';

/** @template T @param {T[]} a @param {number} n @returns {T[][]} */
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
/** @param {unknown} s */
const lc = (s) => String(s ?? '').trim().toLowerCase();
const NAME_COLS = LANGS.map((l) => `(SELECT value FROM translations WHERE sheet_id = s.id AND language = '${l}' AND key = 'product_name') AS name_${l}`).join(',\n\t\t        ');

/** All lists with their size and how many content cells (5 per product) are done. @param {D1} db @param {D1} salesDb */
export async function listTodoLists(db, salesDb) {
	const lists = (await db.prepare(
		`SELECT l.id, l.name, l.created_by, l.created_at, l.updated_at,
		        (SELECT COUNT(*) FROM todo_list_items i WHERE i.list_id = l.id) AS item_count
		 FROM todo_lists l ORDER BY l.updated_at DESC`
	).all()).results ?? [];
	if (!lists.length) return [];
	// Completeness per list: one read of every listed product's content.
	const items = (await db.prepare('SELECT list_id, sku FROM todo_list_items').all()).results ?? [];
	const rows = await contentRows(db, salesDb, [...new Set(items.map((i) => String(i.sku)))]);
	const cells = new Map(rows.map((r) => [lc(r.sku), doneCells(r)]));
	const doneOf = new Map();
	for (const i of items) doneOf.set(i.list_id, (doneOf.get(i.list_id) ?? 0) + (cells.get(lc(i.sku)) ?? 0));
	return /** @type {any[]} */ (lists).map((l) => ({ ...l, done_cells: doneOf.get(l.id) ?? 0, total_cells: Number(l.item_count) * CELLS }));
}

/** @param {D1} db @param {string} id */
export async function getTodoList(db, id) {
	return db.prepare('SELECT * FROM todo_lists WHERE id = ?').bind(id).first();
}

/** @param {D1} db @param {string} name @param {string | null} email */
export async function createTodoList(db, name, email) {
	const id = crypto.randomUUID();
	await db.prepare('INSERT INTO todo_lists (id, name, created_by) VALUES (?, ?, ?)').bind(id, name, email).run();
	return id;
}

/** @param {D1} db @param {string} id @param {string} name */
export async function renameTodoList(db, id, name) {
	await db.prepare("UPDATE todo_lists SET name = ?, updated_at = datetime('now') WHERE id = ?").bind(name, id).run();
}

/** @param {D1} db @param {string} id */
export async function deleteTodoList(db, id) {
	await db.batch([
		db.prepare('DELETE FROM todo_list_items WHERE list_id = ?').bind(id),
		db.prepare('DELETE FROM todo_lists WHERE id = ?').bind(id),
	]);
}

/** Add SKUs (already existing duplicates are skipped). Returns how many were new. @param {D1} db @param {string} id @param {string[]} skus @param {string | null} email */
export async function addTodoItems(db, id, skus, email) {
	const existing = new Set(((await db.prepare('SELECT lower(sku) AS k FROM todo_list_items WHERE list_id = ?').bind(id).all()).results ?? []).map((r) => r.k));
	const fresh = [];
	for (const s of skus) {
		const k = lc(s);
		if (!k || existing.has(k)) continue;
		existing.add(k);
		fresh.push(String(s).trim());
	}
	if (!fresh.length) return 0;
	const stmts = fresh.map((sku) => db.prepare('INSERT OR IGNORE INTO todo_list_items (list_id, sku, added_by) VALUES (?, ?, ?)').bind(id, sku, email));
	stmts.push(db.prepare("UPDATE todo_lists SET updated_at = datetime('now') WHERE id = ?").bind(id));
	for (const c of chunk(stmts, 100)) await db.batch(c);
	return fresh.length;
}

/** @param {D1} db @param {string} id @param {string[]} skus */
export async function removeTodoItems(db, id, skus) {
	const stmts = skus.map((sku) => db.prepare('DELETE FROM todo_list_items WHERE list_id = ? AND sku = ?').bind(id, sku));
	if (!stmts.length) return;
	stmts.push(db.prepare("UPDATE todo_lists SET updated_at = datetime('now') WHERE id = ?").bind(id));
	for (const c of chunk(stmts, 100)) await db.batch(c);
}

/** A product counts as done when it has every preferred piece of content. */
/** The content cells per product: 3D box, flat front, content, people playing, categories. */
export const CELLS = 5;
/** How many of a product's cells are done (0 without a sheet). @param {any} r */
export const doneCells = (r) => (r.sheet_id ? [r.has_3d, r.has_flat, r.content_count > 0, r.people_count > 0, r.category_count > 0].filter(Boolean).length : 0);
/** A product counts as done when it has every preferred piece of content. @param {any} r */
export const isComplete = (r) => doneCells(r) === CELLS;

/**
 * Content overview for SKUs: sheet, name, 3D / flat box, content + people
 * photo counts, category count. SKUs without a sheet come back with sheet_id null.
 * @param {D1} db @param {D1} salesDb @param {string[]} skus
 */
async function contentRows(db, salesDb, skus) {
	if (!skus.length) return [];
	const sheets = [];
	for (const c of chunk(skus, 90)) {
		const res = await db.prepare(
			`SELECT s.id AS sheet_id, s.sku, s.rb_barred,
			        COALESCE(NULLIF(s.box_image_key, ''), NULLIF(s.box_flat_image_key, '')) AS thumb_key,
			        CASE WHEN COALESCE(s.box_image_key, '') != '' THEN 1 ELSE 0 END AS has_3d,
			        CASE WHEN COALESCE(s.box_flat_image_key, '') != '' THEN 1 ELSE 0 END AS has_flat,
			        (SELECT COUNT(*) FROM sheet_images si WHERE si.sheet_id = s.id AND si.type = 'content') AS content_count,
			        (SELECT COUNT(*) FROM sheet_images si WHERE si.sheet_id = s.id AND COALESCE(si.type, 'people_playing') = 'people_playing') AS people_count,
			        ${NAME_COLS}
			 FROM sales_sheets s WHERE lower(s.sku) IN (${c.map(() => 'lower(?)').join(',')})`
		).bind(...c).all();
		sheets.push(...(res.results ?? []));
	}
	const catCount = new Map();
	for (const c of chunk(skus, 90)) {
		const res = await salesDb.prepare(
			`SELECT lower(sku) AS k, COUNT(*) AS n FROM product_category WHERE lower(sku) IN (${c.map(() => 'lower(?)').join(',')}) GROUP BY lower(sku)`
		).bind(...c).all().catch(() => ({ results: [] }));
		for (const r of /** @type {any[]} */ (res.results ?? [])) catCount.set(r.k, r.n);
	}
	const bySku = new Map(/** @type {any[]} */ (sheets).map((s) => [lc(s.sku), s]));
	return skus.map((sku) => {
		const s = bySku.get(lc(sku));
		return {
			sku,
			sheet_id: s?.sheet_id ?? null,
			name: s ? sheetName(s) : '',
			thumb_key: s?.thumb_key ?? null,
			barred: !!s?.rb_barred,
			has_3d: !!s?.has_3d,
			has_flat: !!s?.has_flat,
			content_count: s?.content_count ?? 0,
			people_count: s?.people_count ?? 0,
			category_count: catCount.get(lc(sku)) ?? 0,
		};
	});
}

/** The list's products with their content overview. @param {D1} db @param {D1} salesDb @param {string} id */
export async function listTodoRows(db, salesDb, id) {
	const items = (await db.prepare('SELECT sku, added_at, added_by FROM todo_list_items WHERE list_id = ? ORDER BY added_at, sku').bind(id).all()).results ?? [];
	const rows = await contentRows(db, salesDb, items.map((i) => String(i.sku)));
	return /** @type {any[]} */ (rows.map((r, n) => ({ ...r, added_at: items[n].added_at, complete: isComplete(r), done_cells: doneCells(r) })));
}

/** Publishers (mapped) that have sheets + all series, for the quick import. @param {D1} db @param {D1} salesDb */
export async function importOptions(db, salesDb) {
	const [skus, resolve, series] = await Promise.all([
		db.prepare("SELECT sku FROM sales_sheets WHERE trim(COALESCE(sku, '')) != ''").all(),
		loadMarketResolver(salesDb),
		salesDb.prepare('SELECT id, publisher, name FROM series ORDER BY name COLLATE NOCASE').all().catch(() => ({ results: [] })),
	]);
	const pubs = new Set();
	for (const r of /** @type {any[]} */ (skus.results ?? [])) { const p = resolve(r.sku).mappedPub; if (p) pubs.add(String(p)); }
	return {
		publishers: [...pubs].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })),
		series: series.results ?? [],
	};
}

/**
 * Sheets matching a quick-import filter. Every filter given must match (AND).
 * @param {D1} db @param {D1} salesDb
 * @param {{ publisher?: string, seriesId?: string, q?: string, skus?: string[], includeBarred?: boolean }} f
 * @returns {Promise<{ matches: { sku: string, name: string, barred: boolean }[], notFound: string[] }>}
 */
export async function findSheets(db, salesDb, f) {
	const sheets = (await db.prepare(
		`SELECT s.id, s.sku, s.rb_barred, ${NAME_COLS}
		 FROM sales_sheets s WHERE trim(COALESCE(s.sku, '')) != ''`
	).all()).results ?? [];
	const resolve = f.publisher ? await loadMarketResolver(salesDb) : null;
	let seriesSkus = null;
	if (f.seriesId) {
		const res = await salesDb.prepare('SELECT lower(sku) AS k FROM product_series WHERE series_id = ?').bind(f.seriesId).all();
		seriesSkus = new Set((res.results ?? []).map((r) => r.k));
	}
	const wanted = f.skus?.length ? new Set(f.skus.map(lc)) : null;
	const q = lc(f.q);
	const pub = lc(f.publisher);
	const found = new Set();
	const matches = [];
	for (const s of /** @type {any[]} */ (sheets)) {
		const key = lc(s.sku);
		if (wanted && !wanted.has(key)) continue;
		if (!f.includeBarred && s.rb_barred && !wanted) continue;
		if (seriesSkus && !seriesSkus.has(key)) continue;
		if (resolve && lc(resolve(s.sku).mappedPub) !== pub) continue;
		if (q && !key.includes(q) && !sheetNames(s).some((n) => lc(n).includes(q))) continue;
		found.add(key);
		matches.push({ sku: String(s.sku).trim(), name: sheetName(s), barred: !!s.rb_barred });
	}
	matches.sort((a, b) => a.sku.localeCompare(b.sku, 'en', { numeric: true, sensitivity: 'base' }));
	const notFound = wanted && f.skus ? [...new Set(f.skus.map((x) => x.trim()))].filter((x) => x && !found.has(lc(x))) : [];
	return { matches: matches.slice(0, 2000), notFound };
}

import { json, error } from '@sveltejs/kit';

/**
 * POST /api/images/arrange { sheetId, people: [imageId…], context: [imageId…] }
 * Saves the order of a sheet's People Playing and Context photos, and which of
 * the two types each photo is (a photo dragged from one into the other changes
 * type). Other image types are never touched. (Access: sheet edit, see access.js.)
 */
export async function POST({ request, platform }) {
	const body = await request.json().catch(() => ({}));
	const sheetId = String(body?.sheetId ?? '');
	const ids = (/** @type {any} */ v) => (Array.isArray(v) ? v.map(String) : []);
	const people = ids(body?.people);
	const context = ids(body?.context);
	if (!sheetId) throw error(400, 'Missing sheetId');

	const db = platform?.env?.DB;
	if (!db) throw error(500, 'No database');

	const rows = /** @type {any[]} */ ((await db
		.prepare(`SELECT id, display_order FROM sheet_images WHERE sheet_id = ? AND type IN ('people_playing', 'context')`)
		.bind(sheetId).all()).results ?? []);
	const known = new Map(rows.map((r) => [r.id, r.display_order ?? 0]));
	const wanted = [
		...people.map((id) => ({ id, type: 'people_playing' })),
		...context.map((id) => ({ id, type: 'context' }))
	].filter((w, i, a) => known.has(w.id) && a.findIndex((x) => x.id === w.id) === i);
	if (!wanted.length) return json({ ok: true });

	// Reuse the photos' own order numbers (so they keep their place among the
	// sheet's other images), handed out in the new sequence and kept rising.
	const orders = wanted.map((w) => known.get(w.id)).sort((a, b) => a - b);
	for (let i = 1; i < orders.length; i++) if (orders[i] <= orders[i - 1]) orders[i] = orders[i - 1] + 1;

	await db.batch(wanted.map((w, i) =>
		db.prepare('UPDATE sheet_images SET type = ?, display_order = ? WHERE id = ? AND sheet_id = ?').bind(w.type, orders[i], w.id, sheetId)
	));
	return json({ ok: true });
}

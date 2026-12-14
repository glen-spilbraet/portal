import { json, error } from '@sveltejs/kit';
import { verifySession } from '$lib/auth.js';
import { getAllowedUser } from '$lib/db.js';

const WORKER = 'https://hubspot-sales-sync.glen-16a.workers.dev';
const RECENT_DAYS = 30;
const RUN_DEAD_MS = 15 * 60 * 1000;

async function requireAdmin(cookies, platform) {
	const email = await verifySession(cookies.get('session') ?? '', platform?.env?.APP_SECRET ?? 'dev-secret');
	if (!email) error(401, 'Unauthorised');
	const db = platform?.env?.DB;
	const user = db ? await getAllowedUser(db, email) : null;
	if (!user || user.role !== 'admin') error(403, 'Admins only');
}

/**
 * Manual "sync now" — the same steps as the worker's nightly run, one step per
 * request so no single call runs for minutes (the client walks the steps):
 *   deals    → fresh read of deals closing in the last 30 days — a quick
 *              update incl. today's figures, not a full resync (that is the
 *              nightly run). Returns `since`, the last run BEFORE this one.
 *   changes  → deals edited since `since` (corrections to older deals)
 *   forecast → forecast deal mirror
 *   lines    → line items for changed deals + all forecast deals
 * Caches are keyed on sales_sync_meta.last_run, so they refresh by themselves.
 */
export async function POST({ request, cookies, platform }) {
	await requireAdmin(cookies, platform);
	const secret = platform?.env?.SYNC_SECRET;
	if (!secret) error(500, 'SYNC_SECRET not set in this environment');

	const { step, since } = await request.json().catch(() => ({}));
	const sinceOk = typeof since === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(since);

	let query;
	let prev = null;
	if (step === 'deals') {
		const meta = await platform.env.SALES_DB.prepare('SELECT last_run, status FROM sales_sync_meta WHERE id = 1').first();
		// While running, last_run is the start time. A run that has not finished
		// in 15 minutes was killed (no run takes that long) — let a new one start.
		const age = Date.now() - Date.parse(meta?.last_run ?? '');
		if (meta?.status === 'running' && age < RUN_DEAD_MS) error(409, 'A sync is already running');
		prev = meta?.last_run ?? null;
		query = `recent=${RECENT_DAYS}`;
	} else if (step === 'changes') {
		query = sinceOk ? `incremental=1&modifiedSince=${encodeURIComponent(since)}` : 'incremental=1';
	} else if (step === 'forecast') {
		query = 'forecast=1';
	} else if (step === 'lines') {
		query = sinceOk ? `lineitems=1&since=${encodeURIComponent(since)}` : 'lineitems=1';
	} else {
		error(400, 'step must be deals | changes | forecast | lines');
	}

	const res = await fetch(`${WORKER}/?${query}`, { headers: { Authorization: `Bearer ${secret}` } });
	const body = await res.json().catch(() => ({}));
	if (!res.ok || body.ok === false) error(502, `Sync step "${step}" failed: ${body.error ?? res.status}`);
	delete body.modifiedIds;
	return json({ ...body, ...(step === 'deals' ? { since: prev } : {}) });
}

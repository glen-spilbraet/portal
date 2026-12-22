/**
 * Staff photo, name, title and phone come from the website's employee feed (website admin →
 * Employees; website repo: src/lib/server/employeeFeed.js), so they are kept in one place.
 *
 * - Read: GET EMPLOYEE_FEED_URL with `Authorization: Bearer <EMPLOYEE_FEED_KEY>`; the feed's ETag
 *   is sent back as If-None-Match, so an unchanged feed costs one 304.
 * - Kept: one row per email in website_employees (migration 0146). A Portal user whose email is
 *   there shows those values (read-only on /profile and Admin → Profiles, and in /api/shop/reps);
 *   everyone else keeps the profile on allowed_users.
 * - When: the website POSTs { type: 'employees' } to /api/website-webhook the moment the feed
 *   changes; the nightly /api/warehouse/warm call is the safety net; Admin → Profiles has a button.
 *
 * No `$lib` imports here, so the tests can load this file in plain Node.
 */
import { notifyShops } from './shopNotify.js';

/** @typedef {{ email: string, employee_id: number | null, name: string | null, full_name: string | null, title: string | null, titles: string | null, phone: string | null, photo: string | null, team: string | null, visible: number }} EmployeeRow */

const FIELDS = /** @type {const} */ (['employee_id', 'name', 'full_name', 'title', 'titles', 'phone', 'photo', 'team', 'visible']);
/** What the shop's "Din sælger" shows: a change in any of these is worth telling the shops. */
const REP_FIELDS = /** @type {const} */ (['name', 'title', 'phone', 'photo']);

/** @param {unknown} v @param {number} max */
const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '') || null;

/**
 * One row per email from the feed's employees. A shared address (marketing@ …) can be on several
 * people: the one shown on the About page wins, then the first in the feed's order.
 * @param {unknown} employees
 * @returns {Map<string, EmployeeRow>}
 */
export function rowsByEmail(employees) {
	/** @type {Map<string, EmployeeRow>} */
	const rows = new Map();
	for (const e of Array.isArray(employees) ? employees : []) {
		const email = text(e?.email, 200)?.toLowerCase();
		if (!email || !email.includes('@')) continue;
		const visible = e.visible === false ? 0 : 1;
		const had = rows.get(email);
		if (had && (had.visible || !visible)) continue;
		const titles = e.titles && typeof e.titles === 'object' ? Object.fromEntries(Object.entries(e.titles).filter(([, t]) => typeof t === 'string' && t.trim())) : {};
		const photo = text(e.photo, 600);
		rows.set(email, {
			email,
			employee_id: Number.isInteger(e.id) ? e.id : null,
			name: text(e.name, 80),
			full_name: text(e.full_name, 120),
			title: text(e.title, 120),
			titles: Object.keys(titles).length ? JSON.stringify(titles) : null,
			phone: text(e.phone, 40),
			photo: photo && /^https:\/\//.test(photo) ? photo : null,
			team: text(e.team, 80),
			visible
		});
	}
	return rows;
}

/**
 * The tables come with migration 0146. Until it is applied to a database, the Portal works as
 * before: nobody is synced and a sync says what is missing.
 * @template T @param {() => Promise<T>} run @param {() => T | Promise<T>} without
 * @returns {Promise<T>}
 */
async function ifMigrated(run, without) {
	try { return await run(); }
	catch (e) {
		if (/no such table: website_employee/i.test(e instanceof Error ? e.message : String(e))) return without();
		throw e;
	}
}

/** @param {any} env */
export const feedConfigured = (env) => /^https:\/\//.test(String(env?.EMPLOYEE_FEED_URL ?? '')) && !!env?.EMPLOYEE_FEED_KEY;

/** The website admin's Employees page, for the "edited there" link ('' when no feed is set). @param {any} env */
export function websiteAdminUrl(env) {
	try { return new URL('/admin/employees/', String(env?.EMPLOYEE_FEED_URL)).href; } catch { return ''; }
}

/**
 * Read the feed and bring website_employees in step with it.
 * @param {any} env Pages env (DB, EMPLOYEE_FEED_URL, EMPLOYEE_FEED_KEY)
 * @param {{ fetch?: typeof fetch, force?: boolean, now?: () => string }} [opts] force = read the whole feed even if its ETag is the one we have
 * @returns {Promise<{ ok: boolean, status: 'not_configured' | 'unchanged' | 'synced' | 'error', changed: number, removed: number, repsChanged: boolean, total?: number, error?: string }>}
 */
export function syncEmployees(env, opts = {}) {
	return ifMigrated(() => syncNow(env, opts), () => {
		console.warn('employee feed: migration 0146 is not applied to this database');
		return { ok: false, status: /** @type {const} */ ('error'), changed: 0, removed: 0, repsChanged: false, error: 'migration 0146 (website_employees) is not applied to this database' };
	});
}

/** @param {any} env @param {{ fetch?: typeof fetch, force?: boolean, now?: () => string }} opts @returns {ReturnType<typeof syncEmployees>} */
async function syncNow(env, opts) {
	const none = { changed: 0, removed: 0, repsChanged: false };
	const db = env?.DB;
	if (!db || !feedConfigured(env)) return { ok: false, status: 'not_configured', ...none };
	const send = opts.fetch ?? fetch;
	const now = (opts.now ?? (() => new Date().toISOString()))();
	const url = String(env.EMPLOYEE_FEED_URL);

	/** @param {string} message */
	const failed = async (message) => {
		await db.prepare(
			`INSERT INTO website_employee_feed (id, url, checked_at, error) VALUES (1, ?1, ?2, ?3)
			ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at, error = excluded.error`
		).bind(url, now, message).run().catch(() => {});
		console.warn(`employee feed: ${message}`);
		return { ok: false, status: /** @type {const} */ ('error'), ...none, error: message };
	};

	const state = /** @type {any} */ (await db.prepare('SELECT url, etag FROM website_employee_feed WHERE id = 1').first());
	/** @type {Record<string, string>} */
	const headers = { Authorization: `Bearer ${env.EMPLOYEE_FEED_KEY}`, Accept: 'application/json', 'User-Agent': 'spilbraet-portal/1.0' };
	if (!opts.force && state?.etag && state.url === url) headers['If-None-Match'] = state.etag;

	let res;
	try { res = await send(url, { headers, signal: AbortSignal.timeout(10000) }); }
	catch (e) { return failed(`could not reach the website (${e instanceof Error ? e.message : e})`); }
	if (res.status === 304) {
		await db.prepare('UPDATE website_employee_feed SET checked_at = ?1, error = NULL WHERE id = 1').bind(now).run();
		return { ok: true, status: 'unchanged', ...none };
	}
	if (!res.ok) return failed(res.status === 401 ? 'the website refused the key (401)' : `the website answered ${res.status}`);
	const feed = /** @type {any} */ (await res.json().catch(() => null));
	if (!feed || !Array.isArray(feed.employees)) return failed('the answer was not an employee feed');

	const next = rowsByEmail(feed.employees);
	const had = new Map((/** @type {any[]} */ ((await db.prepare('SELECT * FROM website_employees').all()).results ?? [])).map((r) => [r.email, r]));
	const stmts = [];
	let changed = 0, repsChanged = false;
	for (const row of next.values()) {
		const old = had.get(row.email);
		if (old && FIELDS.every((f) => (old[f] ?? null) === row[f])) continue;
		changed++;
		if (!old || REP_FIELDS.some((f) => (old[f] ?? null) !== row[f])) repsChanged = true;
		stmts.push(db.prepare(
			`INSERT INTO website_employees (email, employee_id, name, full_name, title, titles, phone, photo, team, visible, changed_at)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
			ON CONFLICT (email) DO UPDATE SET employee_id = excluded.employee_id, name = excluded.name, full_name = excluded.full_name,
				title = excluded.title, titles = excluded.titles, phone = excluded.phone, photo = excluded.photo, team = excluded.team,
				visible = excluded.visible, changed_at = excluded.changed_at`
		).bind(row.email, ...FIELDS.map((f) => row[f]), now));
	}
	const gone = [...had.keys()].filter((email) => !next.has(email));
	for (const email of gone) stmts.push(db.prepare('DELETE FROM website_employees WHERE email = ?1').bind(email));
	if (gone.length) repsChanged = true;
	const any = changed + gone.length > 0;
	stmts.push(db.prepare(
		`INSERT INTO website_employee_feed (id, url, etag, checked_at, changed_at, error) VALUES (1, ?1, ?2, ?3, ?4, NULL)
		ON CONFLICT (id) DO UPDATE SET url = excluded.url, etag = excluded.etag, checked_at = excluded.checked_at,
			changed_at = COALESCE(excluded.changed_at, website_employee_feed.changed_at), error = NULL`
	).bind(url, res.headers.get('etag'), now, any ? now : null));
	await db.batch(stmts);
	return { ok: true, status: any ? 'synced' : 'unchanged', changed, removed: gone.length, repsChanged, total: next.size };
}

/**
 * The sync, and a word to the B2B shops when what "Din sælger" shows changed.
 * @param {any} platform SvelteKit platform (env, context.waitUntil)
 * @param {{ fetch?: typeof fetch, force?: boolean, notify?: typeof notifyShops }} [opts]
 */
export async function runEmployeeSync(platform, opts = {}) {
	const result = await syncEmployees(platform?.env, opts);
	if (result.repsChanged) await (opts.notify ?? notifyShops)(platform, { type: 'reps' });
	return result;
}

/** Constant-time compare so the key can't be guessed byte by byte. @param {string | null} a @param {string | undefined} b */
function safeEqual(a, b) {
	if (!a || !b) return false;
	const x = new TextEncoder().encode(a);
	const y = new TextEncoder().encode(b);
	let diff = x.length ^ y.length;
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	return diff === 0;
}

/** @param {unknown} body @param {number} status */
const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/**
 * POST /api/website-webhook — the website telling us something of its changed.
 * Auth: `Authorization: Bearer <EMPLOYEE_FEED_KEY>` (the key the feed is read with).
 * { type: 'employees' } reads the employee feed again; other types are answered and ignored.
 * @param {Request} request @param {any} platform
 * @param {{ fetch?: typeof fetch, notify?: typeof notifyShops }} [opts]
 */
export async function websiteWebhook(request, platform, opts = {}) {
	const auth = request.headers.get('authorization') ?? '';
	if (!safeEqual(auth.startsWith('Bearer ') ? auth.slice(7) : null, platform?.env?.EMPLOYEE_FEED_KEY)) return answer({ message: 'Unauthorised' }, 401);
	const body = /** @type {any} */ (await request.json().catch(() => null));
	if (body?.type !== 'employees') return answer({ ok: true, ignored: true });
	const result = await runEmployeeSync(platform, opts);
	// Our side failing (website unreachable, no database) is a 502, so the website's log shows it.
	return answer(result, result.ok ? 200 : 502);
}

const OWN_COLS = 'u.email, u.role, u.name, u.first_name, u.department, u.phone, u.job_title, u.photo_key, u.profile_updated_at';
const PROFILE_SQL = `SELECT ${OWN_COLS}, w.email AS w_email, w.name AS w_name, w.title AS w_title, w.phone AS w_phone, w.photo AS w_photo, w.changed_at AS w_changed_at
	FROM allowed_users u LEFT JOIN website_employees w ON w.email = LOWER(u.email)`;
/** The same rows with nobody synced, for a database without migration 0146. */
const OWN_SQL = `SELECT ${OWN_COLS}, NULL AS w_email, NULL AS w_name FROM allowed_users u`;

/**
 * @param {any} db @param {string} tail WHERE / ORDER BY @param {any[]} args
 * @returns {Promise<any[]>}
 */
const profileRows = (db, tail, args = []) => {
	const read = (/** @type {string} */ sql) => db.prepare(`${sql} ${tail}`).bind(...args).all().then((/** @type {any} */ r) => r.results ?? []);
	return ifMigrated(() => read(PROFILE_SQL), () => read(OWN_SQL));
};

/**
 * A Portal user's profile as shown: the website's values when their email is in the feed
 * (`synced`), their own from allowed_users otherwise. `photo` is an address ready for <img>.
 * @param {any} r a PROFILE_SQL row @param {string} [origin] put in front of the Portal's own photos
 */
function shownProfile(r, origin = '') {
	const synced = !!r.w_email;
	return {
		email: r.email, role: r.role, first_name: r.first_name, department: r.department, synced,
		name: synced ? r.w_name : r.name,
		job_title: synced ? r.w_title : r.job_title,
		phone: synced ? r.w_phone : r.phone,
		photo: synced ? r.w_photo : r.photo_key ? `${origin}/api/img/${r.photo_key}` : null,
		profile_updated_at: synced ? r.w_changed_at : r.profile_updated_at
	};
}

/** @param {any} db @param {string} email */
export async function shownProfileOf(db, email) {
	const [r] = await profileRows(db, 'WHERE u.email = ?1', [email]);
	return r ? shownProfile(r) : null;
}

/** Every user's profile, for Admin → Profiles. @param {any} db */
export async function shownProfiles(db) {
	const rows = await profileRows(db, `ORDER BY COALESCE(NULLIF(w_name, ''), NULLIF(u.name, ''), u.first_name, u.email) COLLATE NOCASE`);
	return rows.map((r) => shownProfile(r));
}

/** Is this user's profile the website's (so not editable here)? @param {any} db @param {string} email */
export function isSynced(db, email) {
	return ifMigrated(async () => !!(await db.prepare('SELECT 1 FROM website_employees WHERE email = LOWER(?1)').bind(email).first()), () => false);
}

/** How the last read of the feed went, for Admin → Profiles. @param {any} db @returns {Promise<{ checked_at: string | null, error: string | null } | null>} */
export function feedState(db) {
	return ifMigrated(() => db.prepare('SELECT checked_at, error FROM website_employee_feed WHERE id = 1').first(), () => null);
}

/**
 * The answer of GET /api/shop/reps: every Portal user, for the B2B shop's "Din sælger".
 * @param {any} db @param {string} origin this Portal's origin, for its own photos
 * @returns {Promise<{ reps: { email: string, name: string | null, title: string | null, phone: string | null, photo: string | null }[] }>}
 */
export async function repsFeed(db, origin) {
	const rows = await profileRows(db, 'ORDER BY u.email');
	return {
		reps: rows.map((r) => {
			const p = shownProfile(r, origin);
			return { email: String(r.email).toLowerCase(), name: p.name || r.first_name || null, title: p.job_title || null, phone: p.phone || null, photo: p.photo || null };
		})
	};
}

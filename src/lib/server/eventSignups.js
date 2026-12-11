/**
 * Event sign-ups (DB binding). An event's sign-up link is either external (the
 * venue's own page — we only store the URL) or self-hosted: a public Portal page
 * /signup/<code> where people leave first/last name, email and phone.
 */

const uid = () => crypto.randomUUID();

// No 0/O/1/I/L — easy to read and type.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function makeCode(len = 6) {
	const bytes = crypto.getRandomValues(new Uint8Array(len));
	return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

export const SIGNUP_LIMITS = { name: 60, email: 120, phone: 30 };
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** A usable http(s) URL, or null. */
export function cleanSignupUrl(v) {
	let s = String(v ?? '').trim();
	if (!s) return null;
	if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
	try {
		const u = new URL(s);
		return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
	} catch {
		return null;
	}
}

// ── Where the self-hosted page lives ─────────────────────────────────────────
// Our sign-up page is shown by the public website (spilbraet.dk / bradspel.se /
// brettspill.no) when the env var WEBSITE_SIGNUP_ORIGINS names the website for
// that market, e.g. "dk=https://spilbraet.dk,se=https://bradspel.se,no=https://brettspill.no".
// Without it (or for a market it doesn't list) the Portal's own /signup/<code> is used.
// The paths must match the website's routes (website repo: src/lib/menu.js EVENTS_PATH + SIGNUP_PATH).

/** @type {Record<string, string>} */
const COUNTRY_MARKET = { denmark: 'dk', danmark: 'dk', dk: 'dk', sweden: 'se', sverige: 'se', se: 'se', norway: 'no', norge: 'no', no: 'no' };
/** The website market of a venue country; unknown counts as Denmark (same rule as the website). */
export const marketOfCountry = (/** @type {string | null | undefined} */ country) => COUNTRY_MARKET[String(country ?? '').trim().toLowerCase()] ?? 'dk';
export const WEBSITE_SIGNUP_PATH = { dk: 'kommende-events/tilmelding', se: 'kommande-evenemang/anmalan', no: 'kommende-arrangementer/pamelding' };

/** @param {any} env @returns {Record<string, string>} market → origin */
export function websiteOrigins(env) {
	/** @type {Record<string, string>} */
	const out = {};
	for (const part of String(env?.WEBSITE_SIGNUP_ORIGINS ?? '').split(',')) {
		const m = /^\s*(dk|se|no)\s*=\s*(https?:\/\/[^\s/]+)\/?\s*$/i.exec(part);
		if (m) out[m[1].toLowerCase()] = m[2];
	}
	return out;
}

/**
 * Our sign-up page for a code: on the website of the venue's market when configured,
 * else the Portal's own page.
 * @param {string} code @param {string | null | undefined} country @param {string} portalOrigin @param {any} env
 */
export function hostedSignupUrl(code, country, portalOrigin, env) {
	const market = marketOfCountry(country);
	const site = websiteOrigins(env)[market];
	return site ? `${site}/${WEBSITE_SIGNUP_PATH[/** @type {'dk'|'se'|'no'} */ (market)]}/${code}/` : `${portalOrigin}/signup/${code}`;
}

/**
 * The link people should use for this event (external URL or our page), or null.
 * @param {any} event needs signup_mode/url/code and venue_country
 * @param {string} portalOrigin @param {any} env
 */
export function signupLink(event, portalOrigin, env) {
	if (event?.signup_mode === 'external') return event.signup_url || null;
	if (event?.signup_mode === 'hosted' && event.signup_code) return hostedSignupUrl(event.signup_code, event.venue_country, portalOrigin, env);
	return null;
}

/**
 * Save the event's sign-up settings. patch: { mode?: null|'external'|'hosted', url?, open? }.
 * Switching to self-hosted gives the event a code the first time (kept afterwards, so a
 * link already handed out keeps working if you switch back and forth).
 * Returns { error } or { ok }.
 */
export async function setSignupSettings(db, eventId, patch) {
	const ev = await db.prepare('SELECT id, signup_mode, signup_code FROM event WHERE id = ?').bind(eventId).first();
	if (!ev) return { error: 'not_found' };
	const sets = [], vals = [];
	if ('mode' in patch) {
		const mode = patch.mode || null;
		if (mode !== null && mode !== 'external' && mode !== 'hosted') return { error: 'mode' };
		sets.push('signup_mode = ?'); vals.push(mode);
	}
	if ('url' in patch) {
		const url = cleanSignupUrl(patch.url);
		if (patch.url && !url) return { error: 'url' };
		sets.push('signup_url = ?'); vals.push(url);
	}
	if ('open' in patch) { sets.push('signup_open = ?'); vals.push(patch.open ? 1 : 0); }
	if ('max' in patch) {
		const max = patch.max === '' || patch.max == null ? null : Number(patch.max);
		if (max !== null && (!Number.isInteger(max) || max < 1 || max > 100000)) return { error: 'max' };
		sets.push('max_participants = ?'); vals.push(max);
	}
	if (sets.length) await db.prepare(`UPDATE event SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, eventId).run();

	if (patch.mode === 'hosted' && !ev.signup_code) {
		for (let i = 0; i < 5; i++) {
			try {
				await db.prepare('UPDATE event SET signup_code = ? WHERE id = ? AND signup_code IS NULL').bind(makeCode(), eventId).run();
				break;
			} catch (e) {
				if (i === 4) throw e; // code collision → retry
			}
		}
	}
	return { ok: true };
}

/** Event (+ venue) behind a public sign-up code — only while it is self-hosted. */
export async function getEventBySignupCode(db, code) {
	return db.prepare(
		`SELECT e.id, e.title, e.event_date, e.end_date, e.start_time, e.end_time, e.status, e.signup_open, e.max_participants,
		        (SELECT COUNT(*) FROM event_signup s WHERE s.event_id = e.id) AS signed_up,
		        v.name AS venue_name, v.address AS venue_address, v.city AS venue_city, v.country AS venue_country
		 FROM event e LEFT JOIN venue v ON v.id = e.venue_id
		 WHERE e.signup_code = ? AND e.signup_mode = 'hosted'`
	).bind(String(code ?? '').toUpperCase()).first();
}

/**
 * Is the event full? Needs max_participants and signed_up (our sign-ups) on the row.
 * @param {{ max_participants?: number | null, signed_up?: number | null }} e
 */
export const isFull = (e) => e.max_participants != null && (e.signed_up ?? 0) >= e.max_participants;

/** Sign up. Returns { ok, first_name } or { error: missing|email|phone|closed|duplicate|full }. */
export async function addSignup(db, event, input, userAgent) {
	await purgeOldSignupsSometimes(db);
	if (!event.signup_open || event.status === 'cancelled') return { error: 'closed' };
	const first_name = clean(input.first_name, SIGNUP_LIMITS.name);
	const last_name = clean(input.last_name, SIGNUP_LIMITS.name);
	const email = clean(input.email, SIGNUP_LIMITS.email).toLowerCase();
	const phone = clean(input.phone, SIGNUP_LIMITS.phone);
	if (!first_name || !last_name || !email || !phone) return { error: 'missing' };
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: 'email' };
	if (!/^\+?[\d\s\-().]{6,}$/.test(phone)) return { error: 'phone' };
	const dupe = await db.prepare('SELECT 1 FROM event_signup WHERE event_id = ? AND email = ?').bind(event.id, email).first();
	if (dupe) return { error: 'duplicate' };
	let r;
	try {
		// One statement, so two people taking the last spot at once can't both get it.
		r = await db.prepare(
			`INSERT INTO event_signup (id, event_id, first_name, last_name, email, phone, user_agent)
			 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
			 WHERE (SELECT max_participants FROM event WHERE id = ?2) IS NULL
			    OR (SELECT COUNT(*) FROM event_signup WHERE event_id = ?2) < (SELECT max_participants FROM event WHERE id = ?2)`
		).bind(uid(), event.id, first_name, last_name, email, phone, String(userAgent ?? '').slice(0, 250)).run();
	} catch {
		return { error: 'duplicate' }; // UNIQUE(event_id, email) race
	}
	if (!r.meta?.changes) return { error: 'full' };
	return { ok: true, first_name };
}

// ── Retention ────────────────────────────────────────────────────────────────
// Sign-ups are deleted 3 months after the event's last day (the website's privacy
// policy promises this). Pages has no cron, so this runs on activity: every sign-up,
// opening an event, and the website's events feed (read every ~10 minutes), at most
// once an hour per worker instance.

export const SIGNUP_RETENTION_MONTHS = 3;
const PURGE_EVERY_MS = 60 * 60 * 1000;
let lastPurge = 0;

/** Delete sign-ups of events whose last day is more than 3 months ago. Returns how many. */
export async function purgeOldSignups(db) {
	const r = await db.prepare(
		`DELETE FROM event_signup WHERE event_id IN (
		   SELECT id FROM event
		   WHERE COALESCE(NULLIF(end_date, ''), event_date) IS NOT NULL
		     AND COALESCE(NULLIF(end_date, ''), event_date) < date('now', ?))`
	).bind(`-${SIGNUP_RETENTION_MONTHS} months`).run();
	return r.meta?.changes ?? 0;
}

/** purgeOldSignups at most once an hour; never throws (a missing table must not break a page). */
export async function purgeOldSignupsSometimes(db) {
	const now = Date.now();
	if (now - lastPurge < PURGE_EVERY_MS) return;
	lastPurge = now;
	try { await purgeOldSignups(db); } catch (e) { console.error('purgeOldSignups', e); }
}

export async function listSignups(db, eventId) {
	const { results = [] } = await db.prepare(
		'SELECT id, first_name, last_name, email, phone, created_at FROM event_signup WHERE event_id = ? ORDER BY created_at'
	).bind(eventId).all();
	return results;
}

export async function deleteSignup(db, eventId, id) {
	await db.prepare('DELETE FROM event_signup WHERE id = ? AND event_id = ?').bind(id, eventId).run();
}

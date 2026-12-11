/**
 * Event management data layer (venues, contacts, event types, events, event↔SKU
 * links, event assets). All queries run against the `DB` binding. Venue-facing
 * access is via `event.share_token` (unguessable), resolved by getEventByToken.
 */

import { signupLink } from './eventSignups.js';

function uid() { return crypto.randomUUID(); }

/** URL-safe random token for the public venue page. */
function makeShareToken() {
	const bytes = crypto.getRandomValues(new Uint8Array(24));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── Venues ───────────────────────────────────────────────────────────────────

export async function listVenues(db) {
	const [venues, contacts] = await Promise.all([
		db.prepare(
			`SELECT v.*, (SELECT COUNT(*) FROM event e WHERE e.venue_id = v.id) AS event_count,
			        (SELECT COUNT(*) FROM venue_contact c WHERE c.venue_id = v.id) AS contact_count
			 FROM venue v ORDER BY v.name COLLATE NOCASE`
		).all(),
		db.prepare('SELECT * FROM venue_contact ORDER BY created_at').all(),
	]);
	const byVenue = {};
	for (const c of contacts.results ?? []) (byVenue[c.venue_id] ??= []).push(c);
	return (venues.results ?? []).map((v) => ({ ...v, contacts: byVenue[v.id] ?? [] }));
}

export async function getVenue(db, id) {
	const venue = await db.prepare('SELECT * FROM venue WHERE id = ?').bind(id).first();
	if (!venue) return null;
	const contacts = await db.prepare('SELECT * FROM venue_contact WHERE venue_id = ? ORDER BY created_at').bind(id).all();
	return { ...venue, contacts: contacts.results ?? [] };
}

export async function createVenue(db, { name, address, zip, city, country, notes }) {
	const id = uid();
	await db.prepare('INSERT INTO venue (id, name, address, zip, city, country, notes) VALUES (?,?,?,?,?,?,?)')
		.bind(id, name, address ?? null, zip ?? null, city ?? null, country ?? null, notes ?? null).run();
	return id;
}

export async function updateVenue(db, id, patch) {
	const allowed = ['name', 'address', 'zip', 'city', 'country', 'notes'];
	const fields = [], values = [];
	for (const k of allowed) if (k in patch) { fields.push(`${k} = ?`); values.push(patch[k] ?? null); }
	if (!fields.length) return;
	values.push(id);
	await db.prepare(`UPDATE venue SET ${fields.join(', ')} WHERE id = ?`).bind(...values).run();
}

export async function deleteVenue(db, id) {
	await db.batch([
		db.prepare('DELETE FROM venue_contact WHERE venue_id = ?').bind(id),
		db.prepare('UPDATE event SET venue_id = NULL WHERE venue_id = ?').bind(id),
		db.prepare('DELETE FROM venue WHERE id = ?').bind(id),
	]);
}

// ── Venue contacts ─────────────────────────────────────────────────────────────

export async function addContact(db, venueId, { name, phone, email, role, in_email_flow }) {
	const id = uid();
	await db.prepare('INSERT INTO venue_contact (id, venue_id, name, phone, email, role, in_email_flow) VALUES (?,?,?,?,?,?,?)')
		.bind(id, venueId, name ?? null, phone ?? null, email ?? null, role ?? null, in_email_flow === false ? 0 : 1).run();
	return id;
}

export async function updateContact(db, id, patch) {
	const allowed = ['name', 'phone', 'email', 'role', 'in_email_flow'];
	if ('in_email_flow' in patch) patch = { ...patch, in_email_flow: patch.in_email_flow ? 1 : 0 };
	const fields = [], values = [];
	for (const k of allowed) if (k in patch) { fields.push(`${k} = ?`); values.push(patch[k] ?? null); }
	if (!fields.length) return;
	values.push(id);
	await db.prepare(`UPDATE venue_contact SET ${fields.join(', ')} WHERE id = ?`).bind(...values).run();
}

export async function deleteContact(db, id) {
	await db.prepare('DELETE FROM venue_contact WHERE id = ?').bind(id).run();
}

// ── Event types ────────────────────────────────────────────────────────────────

export async function listEventTypes(db) {
	const rows = await db.prepare('SELECT * FROM event_type ORDER BY name COLLATE NOCASE').all();
	return rows.results ?? [];
}

export async function createEventType(db, name) {
	const id = uid();
	await db.prepare('INSERT INTO event_type (id, name) VALUES (?, ?)').bind(id, name).run();
	return id;
}

/** Rename a type. The id is unchanged, so events keep their link. */
export async function updateEventType(db, id, name) {
	await db.prepare('UPDATE event_type SET name = ? WHERE id = ?').bind(name, id).run();
}

/**
 * Whether the public website shows events of this type. The website doesn't
 * show the type itself, so event_type.website_name (migration 0138) is unused.
 */
export async function setEventTypeWebsite(db, id, show) {
	await db.prepare('UPDATE event_type SET show_on_website = ? WHERE id = ?').bind(show ? 1 : 0, id).run();
}

/**
 * Upcoming events for the public website (GET /api/shop/events): planned or
 * confirmed, last day `today` (YYYY-MM-DD) or later, type shown on the website.
 * Public fields only, and only the products switched on for the website
 * (event_sku.show_on_website): a hidden product never leaves the Portal.
 */
export async function listWebsiteEvents(db, today, origin, env) {
	const { results: events = [] } = await db.prepare(
		`SELECT e.id, e.title, e.status, e.event_date, e.end_date, e.start_time, e.end_time, e.entry_fee, e.entry_fee_currency,
		        e.signup_mode, e.signup_url, e.signup_code, e.signup_open, e.max_participants,
		        (SELECT COUNT(*) FROM event_signup s WHERE s.event_id = e.id) AS signed_up,
		        t.id AS type_id, t.name AS type_name,
		        v.name AS venue_name, v.address AS venue_address, v.city AS venue_city, v.country AS venue_country
		 FROM event e JOIN event_type t ON t.id = e.type_id LEFT JOIN venue v ON v.id = e.venue_id
		 WHERE e.status IN ('planned', 'confirmed') AND t.show_on_website = 1
		   AND e.event_date IS NOT NULL AND COALESCE(NULLIF(e.end_date, ''), e.event_date) >= ?
		 ORDER BY e.event_date, e.start_time, e.title`
	).bind(today).all();
	if (!events.length) return [];
	const { results: skus = [] } = await db.prepare(
		`SELECT s.event_id, s.sku FROM event_sku s JOIN event e ON e.id = s.event_id
		 WHERE e.status IN ('planned', 'confirmed') AND s.show_on_website = 1 ORDER BY s.sort, s.sku`
	).all();
	const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
	return events.map((e) => {
		const link = signupLink(e, origin, env);
		const hosted = !!link && e.signup_mode === 'hosted';
		// We only count sign-ups on our own page; the venue's page keeps its own count.
		const full = hosted && e.max_participants != null && e.signed_up >= e.max_participants;
		return {
		id: e.id,
		title: clean(e.title),
		status: e.status,
		type: { id: e.type_id, name: e.type_name },
		date: e.event_date,
		end_date: clean(e.end_date) && e.end_date > e.event_date ? e.end_date : null,
		start_time: clean(e.start_time),
		end_time: clean(e.end_time),
		entry_fee: e.entry_fee ?? null,
		entry_fee_currency: e.entry_fee == null ? null : e.entry_fee_currency,
		venue: e.venue_name ? { name: e.venue_name, address: clean(e.venue_address), city: clean(e.venue_city), country: clean(e.venue_country) } : null,
		// Always the link when there is one (the venue's page or ours); our page can be closed or full.
		signup_url: link,
		signup_open: link ? (hosted ? !!e.signup_open && !full : true) : null,
		signup_full: link ? full : null,
		max_participants: e.max_participants ?? null,
		signed_up: hosted ? e.signed_up : null,
		skus: skus.filter((s) => s.event_id === e.id).map((s) => s.sku)
		};
	});
}

export async function deleteEventType(db, id) {
	await db.batch([
		db.prepare('UPDATE event SET type_id = NULL WHERE type_id = ?').bind(id),
		db.prepare('DELETE FROM event_type WHERE id = ?').bind(id),
	]);
}

// ── Events ─────────────────────────────────────────────────────────────────────

export async function listEvents(db) {
	const rows = await db.prepare(
		`SELECT e.*, v.name AS venue_name, t.name AS type_name,
		        (SELECT COUNT(*) FROM event_sku s WHERE s.event_id = e.id) AS sku_count,
		        (SELECT COUNT(*) FROM event_asset a WHERE a.event_id = e.id) AS asset_count
		 FROM event e
		 LEFT JOIN venue v ON v.id = e.venue_id
		 LEFT JOIN event_type t ON t.id = e.type_id
		 ORDER BY e.event_date IS NULL, e.event_date ASC, e.created_at ASC`
	).all();
	return rows.results ?? [];
}

export async function getEvent(db, id) {
	const event = await db.prepare(
		`SELECT e.*, v.name AS venue_name, v.country AS venue_country, t.name AS type_name
		 FROM event e LEFT JOIN venue v ON v.id = e.venue_id LEFT JOIN event_type t ON t.id = e.type_id
		 WHERE e.id = ?`
	).bind(id).first();
	if (!event) return null;
	const [skus, assets, contacts, tags] = await Promise.all([
		db.prepare('SELECT sku, show_on_website FROM event_sku WHERE event_id = ? ORDER BY sort, sku').bind(id).all(),
		db.prepare('SELECT * FROM event_asset WHERE event_id = ? ORDER BY created_at').bind(id).all(),
		db.prepare('SELECT contact_id FROM event_contact WHERE event_id = ?').bind(id).all(),
		db.prepare(
			`SELECT t.asset_id, t.sku FROM event_asset_sku t JOIN event_asset a ON a.id = t.asset_id
			 WHERE a.event_id = ? ORDER BY t.created_at, t.sku`
		).bind(id).all(),
	]);
	/** @type {Record<string, string[]>} */
	const tagsByAsset = {};
	for (const t of tags.results ?? []) (tagsByAsset[t.asset_id] ??= []).push(t.sku);
	return {
		...event,
		skus: (skus.results ?? []).map((r) => r.sku),
		// Tagged for reporting but not shown on the public website's events page.
		website_hidden_skus: (skus.results ?? []).filter((r) => !r.show_on_website).map((r) => r.sku),
		assets: (assets.results ?? []).map((a) => ({ ...a, skus: tagsByAsset[a.id] ?? [] })),
		contact_ids: (contacts.results ?? []).map((r) => r.contact_id),
	};
}

export async function getEventByToken(db, token) {
	const event = await db.prepare(
		`SELECT e.*, v.name AS venue_name, v.address AS venue_address, v.country AS venue_country, t.name AS type_name
		 FROM event e LEFT JOIN venue v ON v.id = e.venue_id LEFT JOIN event_type t ON t.id = e.type_id
		 WHERE e.share_token = ?`
	).bind(token).first();
	if (!event) return null;
	const [skus, assets] = await Promise.all([
		db.prepare('SELECT sku FROM event_sku WHERE event_id = ? ORDER BY sort, sku').bind(event.id).all(),
		db.prepare('SELECT * FROM event_asset WHERE event_id = ? ORDER BY created_at').bind(event.id).all(),
	]);
	return {
		...event,
		skus: (skus.results ?? []).map((r) => r.sku),
		assets: (assets.results ?? []).map(({ rating, ...a }) => a), // internal rating stays internal
	};
}

export async function createEvent(db, patch) {
	const id = uid();
	const share_token = makeShareToken();
	await db.prepare(
		`INSERT INTO event (id, venue_id, type_id, title, event_date, end_date, start_time, end_time,
		                    entry_fee, entry_fee_currency, participants_expected, participants_actual, status, share_token, notes)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
	).bind(
		id, patch.venue_id ?? null, patch.type_id ?? null, patch.title ?? null,
		patch.event_date ?? null, patch.end_date ?? null, patch.start_time ?? null, patch.end_time ?? null,
		patch.entry_fee ?? null, patch.entry_fee_currency ?? 'DKK', patch.participants_expected ?? null, patch.participants_actual ?? null,
		patch.status ?? 'planned', share_token, patch.notes ?? null
	).run();
	return id;
}

export async function updateEvent(db, id, patch) {
	const allowed = ['venue_id', 'type_id', 'title', 'event_date', 'end_date', 'start_time', 'end_time',
		'entry_fee', 'entry_fee_currency', 'participants_expected', 'participants_actual', 'status', 'notes'];
	const fields = [], values = [];
	for (const k of allowed) if (k in patch) { fields.push(`${k} = ?`); values.push(patch[k] === '' ? null : patch[k]); }
	if (!fields.length) return;
	values.push(id);
	await db.prepare(`UPDATE event SET ${fields.join(', ')} WHERE id = ?`).bind(...values).run();
}

export async function deleteEvent(db, id) {
	await db.batch([
		db.prepare('DELETE FROM event_sku WHERE event_id = ?').bind(id),
		db.prepare('DELETE FROM event_asset_sku WHERE asset_id IN (SELECT id FROM event_asset WHERE event_id = ?)').bind(id),
		db.prepare('DELETE FROM event_asset WHERE event_id = ?').bind(id),
		db.prepare('DELETE FROM event_guru_opening WHERE event_id = ?').bind(id),
		db.prepare('DELETE FROM event_guru WHERE event_id = ?').bind(id),
		db.prepare('DELETE FROM event_signup WHERE event_id = ?').bind(id),
		db.prepare('DELETE FROM event WHERE id = ?').bind(id),
	]);
}

/** Rotate the share token (invalidates the old venue link). */
export async function rotateShareToken(db, id) {
	const token = makeShareToken();
	await db.prepare('UPDATE event SET share_token = ? WHERE id = ?').bind(token, id).run();
	return token;
}

// ── Event ↔ SKU links ────────────────────────────────────────────────────────

/** Replace the full SKU set for an event (ordered). */
export async function setEventSkus(db, eventId, skus) {
	const clean = [...new Set((skus ?? []).map((s) => String(s).trim()).filter(Boolean))];
	// The set is rewritten, so each product's website switch is carried over.
	const before = await db.prepare('SELECT sku FROM event_sku WHERE event_id = ? AND show_on_website = 0').bind(eventId).all();
	const hidden = new Set((before.results ?? []).map((r) => r.sku));
	const stmts = [db.prepare('DELETE FROM event_sku WHERE event_id = ?').bind(eventId)];
	clean.forEach((sku, i) => {
		stmts.push(db.prepare('INSERT INTO event_sku (event_id, sku, sort, show_on_website) VALUES (?,?,?,?)').bind(eventId, sku, i, hidden.has(sku) ? 0 : 1));
	});
	await db.batch(stmts);
}

/**
 * Whether one product tagged on an event is shown on the public website's
 * events page. Off = still tagged (reporting, venue page), but not in the
 * website feed. @returns {Promise<boolean>} false when the product isn't on the event
 */
export async function setEventSkuWebsite(db, eventId, sku, show) {
	const res = await db.prepare('UPDATE event_sku SET show_on_website = ? WHERE event_id = ? AND sku = ?').bind(show ? 1 : 0, eventId, sku).run();
	return !!res.meta?.changes;
}

// ── Event ↔ contacts (attached venue contacts) ───────────────────────────────

/** Attach contacts to an event (default in flow). Idempotent — preserves flags. */
export async function addEventContacts(db, eventId, contactIds) {
	const clean = [...new Set((contactIds ?? []).map((c) => String(c)))];
	if (!clean.length) return;
	const stmts = clean.map((cid) =>
		db.prepare('INSERT INTO event_contact (event_id, contact_id, in_email_flow) VALUES (?,?,1) ON CONFLICT(event_id, contact_id) DO NOTHING').bind(eventId, cid)
	);
	await db.batch(stmts);
}

export async function removeEventContact(db, eventId, contactId) {
	await db.prepare('DELETE FROM event_contact WHERE event_id = ? AND contact_id = ?').bind(eventId, contactId).run();
}

/** Per-event email-flow toggle for a contact. */
export async function setEventContactFlow(db, eventId, contactId, val) {
	await db.prepare('UPDATE event_contact SET in_email_flow = ? WHERE event_id = ? AND contact_id = ?')
		.bind(val ? 1 : 0, eventId, contactId).run();
}

/** Attached contacts with their details + the per-event flow flag. */
export async function listEventContacts(db, eventId) {
	const rows = await db.prepare(
		`SELECT c.*, ec.in_email_flow AS event_flow
		 FROM event_contact ec JOIN venue_contact c ON c.id = ec.contact_id
		 WHERE ec.event_id = ? ORDER BY c.created_at`
	).bind(eventId).all();
	return rows.results ?? [];
}

// ── Participants (with change log) ────────────────────────────────────────────

/**
 * Set one participant field ('expected' | 'actual') and log the change.
 * @param {any} db
 * @param {string} eventId
 * @param {'expected'|'actual'} field
 * @param {number|string|null} value
 * @param {'venue'|'internal'} source
 * @param {string} actor
 */
export async function setParticipants(db, eventId, field, value, source, actor) {
	const col = field === 'actual' ? 'participants_actual' : 'participants_expected';
	const cur = await db.prepare(`SELECT ${col} AS v FROM event WHERE id = ?`).bind(eventId).first();
	const oldVal = cur?.v ?? null;
	const newVal = value === '' || value == null ? null : Number(value);
	if (oldVal === newVal) return { changed: false };
	await db.batch([
		db.prepare(`UPDATE event SET ${col} = ? WHERE id = ?`).bind(newVal, eventId),
		db.prepare(
			`INSERT INTO event_participant_log (id, event_id, field, old_value, new_value, source, actor)
			 VALUES (?,?,?,?,?,?,?)`
		).bind(uid(), eventId, field, oldVal, newVal, source, actor ?? null),
	]);
	return { changed: true, oldVal, newVal };
}

export async function listParticipantLog(db, eventId) {
	const rows = await db.prepare(
		'SELECT * FROM event_participant_log WHERE event_id = ? ORDER BY created_at DESC'
	).bind(eventId).all();
	return rows.results ?? [];
}

// ── Event assets ───────────────────────────────────────────────────────────────

/**
 * @param {any} db
 * @param {string} eventId
 * @param {{ category?: string, kind?: string, r2_key: string, filename?: string|null, content_type?: string|null, size?: number|null, source?: string, uploaded_by?: string|null, shared_with_venue?: boolean }} opts
 */
export async function addAsset(db, eventId, opts) {
	const { category, kind, r2_key, filename, content_type, size, source, uploaded_by, shared_with_venue } = opts;
	const id = uid();
	await db.prepare(
		`INSERT INTO event_asset (id, event_id, category, kind, r2_key, filename, content_type, size, source, shared_with_venue, uploaded_by)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?)`
	).bind(
		id, eventId, category ?? 'media', kind ?? 'file', r2_key, filename ?? null,
		content_type ?? null, size ?? null, source ?? 'internal',
		shared_with_venue === false ? 0 : 1, uploaded_by ?? null
	).run();
	return id;
}

export async function getAsset(db, id) {
	return db.prepare('SELECT * FROM event_asset WHERE id = ?').bind(id).first();
}

export async function deleteAsset(db, id) {
	await db.batch([
		db.prepare('DELETE FROM event_asset_sku WHERE asset_id = ?').bind(id),
		db.prepare('DELETE FROM event_asset WHERE id = ?').bind(id),
	]);
}

export const ASSET_RATINGS = ['good', 'semi', 'bad'];

/** Set (or clear with null) the internal quality rating of an asset. */
export async function setAssetRating(db, id, rating) {
	const r = ASSET_RATINGS.includes(rating) ? rating : null;
	await db.prepare('UPDATE event_asset SET rating = ? WHERE id = ?').bind(r, id).run();
	return r;
}

// ── Asset ↔ SKU tags (which products are on a photo) ─────────────────────────

/**
 * Replace the product tags on one asset. Any tagged SKU not yet linked to the
 * asset's event is appended to event_sku, so tagging also maps the product.
 * @returns {Promise<{ skus: string[], mapped: string[] }>} final tags + SKUs newly added to the event
 */
export async function setAssetSkus(db, assetId, skus) {
	const asset = await db.prepare('SELECT id, event_id FROM event_asset WHERE id = ?').bind(assetId).first();
	if (!asset) return null;
	const clean = [...new Set((skus ?? []).map((s) => String(s).trim()).filter(Boolean))];

	const existing = await db.prepare('SELECT sku, sort FROM event_sku WHERE event_id = ?').bind(asset.event_id).all();
	const onEvent = new Set((existing.results ?? []).map((r) => r.sku));
	let nextSort = Math.max(-1, ...(existing.results ?? []).map((r) => r.sort ?? 0)) + 1;
	const mapped = clean.filter((s) => !onEvent.has(s));

	const stmts = [db.prepare('DELETE FROM event_asset_sku WHERE asset_id = ?').bind(assetId)];
	for (const sku of clean) stmts.push(db.prepare('INSERT INTO event_asset_sku (asset_id, sku) VALUES (?,?)').bind(assetId, sku));
	for (const sku of mapped) stmts.push(db.prepare('INSERT OR IGNORE INTO event_sku (event_id, sku, sort) VALUES (?,?,?)').bind(asset.event_id, sku, nextSort++));
	await db.batch(stmts);
	return { skus: clean, mapped };
}

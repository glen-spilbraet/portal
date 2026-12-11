import { json, error } from '@sveltejs/kit';
import { requireWebsiteKey } from '$lib/server/shopFeedAuth.js';
import { getEventBySignupCode, addSignup, marketOfCountry, isFull } from '$lib/server/eventSignups.js';

/**
 * The public website's event sign-up page (spilbraet.dk/kommende-events/tilmelding/<CODE>/ …)
 * reads and writes through here, server to server. Auth: `Authorization: Bearer <WEBSITE_FEED_KEY>`.
 *
 * GET  → { market: 'dk'|'se'|'no', open: boolean, full: boolean, max_participants: number | null, signed_up: number,
 *          event: { title, date, end_date, start_time, end_time, venue: { name, address, city, country } | null } }
 *        404 when the code is unknown or the event no longer uses our sign-up page.
 * POST { first_name, last_name, email, phone, user_agent? }
 *      → 200 { ok: true, first_name }
 *      → 400 { error: 'missing' | 'email' | 'phone' | 'duplicate' }, 409 { error: 'closed' | 'full' }
 * Sign-ups show on the event in the Portal.
 */
async function load(platform, code) {
	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');
	const ev = await getEventBySignupCode(db, code);
	if (!ev) error(404, 'Not found');
	return { db, ev };
}

export async function GET({ params, request, platform }) {
	requireWebsiteKey(request, platform?.env);
	const { ev } = await load(platform, params.code);
	const s = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
	return json({
		market: marketOfCountry(ev.venue_country),
		open: !!ev.signup_open && ev.status !== 'cancelled' && !isFull(ev),
		full: isFull(ev),
		max_participants: ev.max_participants ?? null,
		signed_up: ev.signed_up ?? 0,
		event: {
			title: s(ev.title), date: ev.event_date,
			end_date: s(ev.end_date) && ev.end_date > ev.event_date ? ev.end_date : null,
			start_time: s(ev.start_time), end_time: s(ev.end_time),
			venue: ev.venue_name ? { name: ev.venue_name, address: s(ev.venue_address), city: s(ev.venue_city), country: s(ev.venue_country) } : null,
		},
	}, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST({ params, request, platform }) {
	requireWebsiteKey(request, platform?.env);
	const { db, ev } = await load(platform, params.code);
	const body = await request.json().catch(() => ({}));
	const r = await addSignup(db, ev, body, body?.user_agent ?? null);
	if (r.error) return json({ error: r.error }, { status: r.error === 'closed' || r.error === 'full' ? 409 : 400 });
	return json(r);
}

import { error, fail, redirect } from '@sveltejs/kit';
import { getEventBySignupCode, addSignup, hostedSignupUrl, isFull } from '$lib/server/eventSignups.js';
import { tenderLang } from '$lib/guruTender.js';

// Public sign-up page for an event (/signup/<code>); the code is the only key.
async function loadEvent(platform, code) {
	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');
	const ev = await getEventBySignupCode(db, code);
	if (!ev) error(404, 'This sign-up link is not valid.');
	return { db, ev };
}

export async function load({ params, platform, url }) {
	const { ev } = await loadEvent(platform, params.code);
	// When the website shows our sign-up page, links handed out earlier go there.
	const target = hostedSignupUrl(String(params.code).toUpperCase(), ev.venue_country, url.origin, platform?.env);
	if (!target.startsWith(url.origin)) redirect(302, target);
	return {
		lang: tenderLang(ev.venue_country),
		open: !!ev.signup_open && ev.status !== 'cancelled',
		full: isFull(ev),
		event: {
			title: ev.title || '',
			date: ev.event_date, end_date: ev.end_date, start_time: ev.start_time, end_time: ev.end_time,
			venue: ev.venue_name ? [ev.venue_name, ev.venue_address, ev.venue_city].filter(Boolean).join(', ') : null,
		},
	};
}

export const actions = {
	default: async ({ params, platform, request }) => {
		const { db, ev } = await loadEvent(platform, params.code);
		const f = Object.fromEntries(await request.formData());
		const values = { first_name: f.first_name, last_name: f.last_name, email: f.email, phone: f.phone };
		if (f.website) return { done: true, first_name: String(f.first_name ?? '') }; // honeypot: bots fill every field
		const r = await addSignup(db, ev, values, request.headers.get('user-agent'));
		if (r.error) return fail(r.error === 'closed' || r.error === 'full' ? 409 : 400, { error: r.error, values });
		return { done: true, first_name: r.first_name };
	},
};

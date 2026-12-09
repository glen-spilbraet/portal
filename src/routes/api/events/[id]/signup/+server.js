import { json } from '@sveltejs/kit';
import { requireEvents } from '$lib/server/eventsAuth.js';
import { setSignupSettings } from '$lib/server/eventSignups.js';

// Sign-up settings: { mode: null|'external'|'hosted', url, open }.
export async function PUT(event) {
	const { db } = await requireEvents(event);
	const body = await event.request.json().catch(() => ({}));
	const r = await setSignupSettings(db, event.params.id, body);
	if (r.error) return json({ error: r.error }, { status: r.error === 'not_found' ? 404 : 400 });
	return json({ ok: true });
}

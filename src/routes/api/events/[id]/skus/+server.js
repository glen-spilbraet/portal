import { json } from '@sveltejs/kit';
import { requireEvents } from '$lib/server/eventsAuth.js';
import { setEventSkus, setEventSkuWebsite } from '$lib/server/events.js';

export async function PUT(event) {
	const { db } = await requireEvents(event);
	const body = await event.request.json().catch(() => ({}));
	await setEventSkus(db, event.params.id, Array.isArray(body?.skus) ? body.skus : []);
	return json({ ok: true });
}

/** Show or hide one tagged product on the public website: { sku, show_on_website }. */
export async function PATCH(event) {
	const { db } = await requireEvents(event);
	const body = await event.request.json().catch(() => ({}));
	if (typeof body?.sku !== 'string' || typeof body?.show_on_website !== 'boolean') return json({ message: 'sku and show_on_website are required' }, { status: 400 });
	const found = await setEventSkuWebsite(db, event.params.id, body.sku, body.show_on_website);
	if (!found) return json({ message: 'That product is not on this event' }, { status: 404 });
	return json({ ok: true });
}

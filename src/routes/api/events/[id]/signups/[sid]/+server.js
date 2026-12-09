import { json } from '@sveltejs/kit';
import { requireEvents } from '$lib/server/eventsAuth.js';
import { deleteSignup } from '$lib/server/eventSignups.js';

export async function DELETE(event) {
	const { db } = await requireEvents(event);
	await deleteSignup(db, event.params.id, event.params.sid);
	return json({ ok: true });
}

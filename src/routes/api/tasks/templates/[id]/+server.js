import { json, error } from '@sveltejs/kit';
import { requireTasks } from '$lib/server/tasksAuth.js';
import { saveTemplate, deleteTemplate } from '$lib/server/taskTemplates.js';

// Saves the whole template: { name, board_id, items: [{ name, offset_days, assignee_email, priority }] }
export async function PUT(event) {
	const { db } = await requireTasks(event);
	const body = await event.request.json().catch(() => ({}));
	if (!String(body.name ?? '').trim()) error(400, 'Name required');
	const items = await saveTemplate(db, event.params.id, body);
	return json({ ok: true, items });
}

export async function DELETE(event) {
	const { db } = await requireTasks(event);
	await deleteTemplate(db, event.params.id);
	return json({ ok: true });
}

import { json } from '@sveltejs/kit';
import { requireTasks } from '$lib/server/tasksAuth.js';
import { createTemplate } from '$lib/server/taskTemplates.js';

export async function POST(event) {
	const { db, email } = await requireTasks(event);
	const body = await event.request.json().catch(() => ({}));
	const name = String(body.name ?? '').trim() || 'New template';
	const id = await createTemplate(db, { name, board_id: body.board_id || null, createdBy: email });
	return json({ id, name, board_id: body.board_id || null, items: [] });
}

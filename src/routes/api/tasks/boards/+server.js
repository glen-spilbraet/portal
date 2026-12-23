import { json } from '@sveltejs/kit';
import { requireTasks } from '$lib/server/tasksAuth.js';
import { createBoard, updateBoard } from '$lib/server/tasks.js';

export async function POST(event) {
	const { db, email } = await requireTasks(event);
	const body = await event.request.json().catch(() => ({}));
	const name = (body.name ?? '').trim() || 'New board';
	const id = await createBoard(db, { name, createdBy: email });
	const icon = typeof body.icon === 'string' && /^[a-z0-9_-]{1,32}$/i.test(body.icon) ? body.icon : null;
	if (icon) await updateBoard(db, id, { icon });
	return json({ id, name, icon: icon ?? 'board' });
}

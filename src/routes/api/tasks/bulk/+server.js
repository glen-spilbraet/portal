import { json, error } from '@sveltejs/kit';
import { requireTasks } from '$lib/server/tasksAuth.js';
import { createTasks } from '$lib/server/tasks.js';

// Creates several tasks on one board at once (used by task templates).
// Body: { board_id, tasks: [{ name, due_date, assignee_email, priority }], associations? }
export async function POST(event) {
	const { db, email } = await requireTasks(event);
	const body = await event.request.json().catch(() => ({}));
	if (!body.board_id) error(400, 'board_id required');
	const items = (Array.isArray(body.tasks) ? body.tasks : []).filter((t) => String(t?.name ?? '').trim());
	if (!items.length) error(400, 'No tasks to create');
	if (items.length > 100) error(400, 'Too many tasks (max 100)');
	const board = await db.prepare('SELECT id FROM task_boards WHERE id = ?').bind(body.board_id).first();
	if (!board) error(400, 'Board not found');
	const ids = await createTasks(db, { board_id: body.board_id, items, createdBy: email, associations: body.associations });
	return json({ ids });
}

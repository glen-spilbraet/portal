import { error } from '@sveltejs/kit';
import { listBoards } from '$lib/server/tasks.js';
import { listTemplates } from '$lib/server/taskTemplates.js';
import { listAllowedUsers } from '$lib/db.js';

export async function load({ parent, platform }) {
	const { user } = await parent();
	// Needs the `tasks` permission — checked by the access gate for /tasks.

	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');

	const [templates, boards, users] = await Promise.all([
		listTemplates(db),
		listBoards(db),
		listAllowedUsers(db),
	]);
	return {
		user,
		templates,
		boards: boards.map((b) => ({ id: b.id, name: b.name })),
		users: (users ?? []).map((u) => ({ email: u.email, name: u.first_name || u.name || u.email })),
	};
}

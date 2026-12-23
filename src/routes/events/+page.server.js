import { error } from '@sveltejs/kit';
import { listEvents, listEventTypes } from '$lib/server/events.js';
import { eventTaskCounts } from '$lib/server/tasks.js';

export async function load({ parent, platform }) {
	const { user } = await parent();
	if (!user?.permissions?.events) error(403, "You don't have access to this section.");

	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');

	// Task counts only for users who can open Tasks. Dates are Danish local time.
	const canTasks = !!user?.permissions?.tasks;
	const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' }).format(new Date());

	const [events, venues, types, taskCounts] = await Promise.all([
		listEvents(db),
		db.prepare('SELECT id, name, city FROM venue ORDER BY name COLLATE NOCASE').all().then((r) => r.results ?? []),
		listEventTypes(db),
		canTasks ? eventTaskCounts(db, today).catch(() => ({})) : {},
	]);
	return { user, events, venues, types, canTasks, taskCounts };
}

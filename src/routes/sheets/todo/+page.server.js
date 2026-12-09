import { fail, redirect } from '@sveltejs/kit';
import { listTodoLists, createTodoList } from '$lib/server/todoLists.js';

// Access (sheets edit) is enforced by the gate + root layout (isSheetEditPath).

export async function load({ platform }) {
	const db = platform?.env?.DB;
	if (!db) return { lists: [] };
	return { lists: await listTodoLists(db, platform?.env?.SALES_DB ?? db) };
}

export const actions = {
	create: async ({ request, platform, locals }) => {
		const db = platform?.env?.DB;
		if (!db) return fail(500, { error: 'DB unavailable' });
		const name = String((await request.formData()).get('name') ?? '').trim().slice(0, 120);
		if (!name) return fail(400, { error: 'Give the list a name.' });
		const id = await createTodoList(db, name, /** @type {any} */ (locals).auth?.email ?? null);
		redirect(303, `/sheets/todo/${id}`);
	},
};

import { fail, redirect, error } from '@sveltejs/kit';
import {
	getTodoList, listTodoRows, importOptions, findSheets,
	addTodoItems, removeTodoItems, renameTodoList, deleteTodoList,
} from '$lib/server/todoLists.js';

// Access (sheets edit) is enforced by the gate + root layout (isSheetEditPath).

export async function load({ params, platform }) {
	const db = platform?.env?.DB;
	if (!db) error(503, 'Database unavailable');
	const salesDb = platform?.env?.SALES_DB ?? db;
	const list = await getTodoList(db, params.id);
	if (!list) error(404, 'Todo list not found');
	const [rows, options] = await Promise.all([listTodoRows(db, salesDb, params.id), importOptions(db, salesDb)]);
	return { list, rows, options };
}

/** @param {FormData} d @param {string} k */
const str = (d, k) => String(d.get(k) ?? '').trim();
/** Pasted SKUs: one per line / comma / tab / semicolon (spaces inside a SKU are kept). @param {string} s */
const splitSkus = (s) => s.split(/[\r\n,;\t]+/).map((x) => x.trim()).filter(Boolean).slice(0, 3000);

export const actions = {
	find: async ({ request, params, platform }) => {
		const db = platform?.env?.DB;
		if (!db) return fail(500, { error: 'DB unavailable' });
		const d = await request.formData();
		const f = {
			publisher: str(d, 'publisher'),
			seriesId: str(d, 'series'),
			q: str(d, 'q').slice(0, 100),
			skus: splitSkus(str(d, 'skus')),
			includeBarred: d.get('barred') === '1',
		};
		if (!f.publisher && !f.seriesId && !f.q && !f.skus.length) return fail(400, { error: 'Pick a publisher or series, type a name, or paste SKUs.' });
		const res = await findSheets(db, platform?.env?.SALES_DB ?? db, f);
		return { found: { ...res, listId: params.id } };
	},

	add: async ({ request, params, platform, locals }) => {
		const db = platform?.env?.DB;
		if (!db) return fail(500, { error: 'DB unavailable' });
		const skus = (await request.formData()).getAll('sku').map((x) => String(x).trim()).filter(Boolean);
		const n = await addTodoItems(db, params.id, skus, /** @type {any} */ (locals).auth?.email ?? null);
		return { added: n };
	},

	remove: async ({ request, params, platform }) => {
		const db = platform?.env?.DB;
		if (!db) return fail(500, { error: 'DB unavailable' });
		const skus = (await request.formData()).getAll('sku').map((x) => String(x));
		await removeTodoItems(db, params.id, skus);
		return { removed: skus.length };
	},

	rename: async ({ request, params, platform }) => {
		const db = platform?.env?.DB;
		if (!db) return fail(500, { error: 'DB unavailable' });
		const name = str(await request.formData(), 'name').slice(0, 120);
		if (!name) return fail(400, { error: 'Give the list a name.' });
		await renameTodoList(db, params.id, name);
		return { renamed: true };
	},

	delete: async ({ params, platform }) => {
		const db = platform?.env?.DB;
		if (!db) return fail(500, { error: 'DB unavailable' });
		await deleteTodoList(db, params.id);
		redirect(303, '/sheets/todo');
	},
};

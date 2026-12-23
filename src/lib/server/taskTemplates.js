/**
 * Task templates: a named list of tasks created in one go (Tasks → Templates).
 * Runs against the `DB` binding. The placeholder rules live in
 * `$lib/taskTemplates.js` (shared with the browser).
 */
import { PRIORITIES } from '$lib/server/tasks.js';

function uid() { return crypto.randomUUID(); }

export async function listTemplates(db) {
	const [tpls, items] = await Promise.all([
		db.prepare('SELECT * FROM task_templates ORDER BY name COLLATE NOCASE, created_at').all(),
		db.prepare('SELECT * FROM task_template_items ORDER BY position, offset_days').all(),
	]);
	const byTpl = {};
	for (const i of items.results ?? []) (byTpl[i.template_id] ??= []).push(i);
	return (tpls.results ?? []).map((t) => ({ ...t, items: byTpl[t.id] ?? [] }));
}

export async function createTemplate(db, { name, board_id, createdBy }) {
	const id = uid();
	await db.prepare('INSERT INTO task_templates (id, name, board_id, created_by) VALUES (?,?,?,?)')
		.bind(id, name ?? '', board_id ?? null, createdBy ?? null).run();
	return id;
}

/** Saves the whole template: name, default board and its task lines (replaced). */
export async function saveTemplate(db, id, { name, board_id, items }) {
	const stmts = [
		db.prepare(`UPDATE task_templates SET name = ?, board_id = ?, updated_at = datetime('now') WHERE id = ?`)
			.bind(String(name ?? '').trim(), board_id || null, id),
		db.prepare('DELETE FROM task_template_items WHERE template_id = ?').bind(id),
	];
	const saved = [];
	(Array.isArray(items) ? items : []).slice(0, 100).forEach((it, i) => {
		const row = {
			id: uid(), template_id: id,
			name: String(it?.name ?? '').trim(),
			offset_days: Math.max(-3650, Math.min(3650, Math.round(Number(it?.offset_days) || 0))),
			assignee_email: it?.assignee_email || null,
			priority: PRIORITIES.includes(it?.priority) ? it.priority : 'medium',
			position: i,
		};
		saved.push(row);
		stmts.push(
			db.prepare('INSERT INTO task_template_items (id, template_id, name, offset_days, assignee_email, priority, position) VALUES (?,?,?,?,?,?,?)')
				.bind(row.id, id, row.name, row.offset_days, row.assignee_email, row.priority, row.position)
		);
	});
	await db.batch(stmts);
	return saved;
}

export async function deleteTemplate(db, id) {
	await db.batch([
		db.prepare('DELETE FROM task_template_items WHERE template_id = ?').bind(id),
		db.prepare('DELETE FROM task_templates WHERE id = ?').bind(id),
	]);
}

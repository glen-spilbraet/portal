/**
 * Task-management data layer (boards, tasks, task↔entity associations).
 * Runs against the `DB` binding. Customer-association search runs against
 * SALES_DB (the shared sales mirror) — see searchCustomerAssoc.
 */

function uid() { return crypto.randomUUID(); }

export const STATUSES   = ['not_started', 'working', 'stuck', 'waiting_approval', 'done'];
export const PRIORITIES = ['low', 'medium', 'high', 'critical'];
export const ASSOC_KINDS = ['product', 'customer', 'event'];

// ── Boards ───────────────────────────────────────────────────────────────────

export async function listBoards(db) {
	const rows = await db.prepare(
		'SELECT * FROM task_boards WHERE archived = 0 ORDER BY position ASC, created_at ASC'
	).all();
	return rows.results ?? [];
}

export async function createBoard(db, { name, createdBy }) {
	const id  = uid();
	const pos = await db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM task_boards WHERE archived = 0').first();
	await db.prepare('INSERT INTO task_boards (id, name, position, created_by) VALUES (?,?,?,?)')
		.bind(id, name, pos?.p ?? 0, createdBy ?? null).run();
	return id;
}

export async function updateBoard(db, id, patch) {
	const allowed = ['name', 'position', 'archived', 'view_type', 'icon'];
	const fields = [], values = [];
	for (const k of allowed) if (k in patch) { fields.push(`${k} = ?`); values.push(patch[k]); }
	if (!fields.length) return;
	values.push(id);
	await db.prepare(`UPDATE task_boards SET ${fields.join(', ')} WHERE id = ?`).bind(...values).run();
}

export async function deleteBoard(db, id) {
	await db.batch([
		db.prepare('DELETE FROM task_associations WHERE task_id IN (SELECT id FROM tasks WHERE board_id = ?)').bind(id),
		db.prepare('DELETE FROM tasks WHERE board_id = ?').bind(id),
		db.prepare('DELETE FROM task_boards WHERE id = ?').bind(id),
	]);
}

// ── Tasks ────────────────────────────────────────────────────────────────────

export async function listTasks(db) {
	const [tasks, assoc] = await Promise.all([
		db.prepare('SELECT * FROM tasks ORDER BY position ASC, created_at ASC').all(),
		db.prepare('SELECT * FROM task_associations ORDER BY created_at ASC').all(),
	]);
	const byTask = {};
	for (const a of assoc.results ?? []) (byTask[a.task_id] ??= []).push(a);
	return (tasks.results ?? []).map((t) => ({ ...t, associations: byTask[t.id] ?? [] }));
}

// Insert statements for one task with its optional fields and links.
function taskInsertStmts(db, { id, board_id, name, position, createdBy, fields = {}, associations = [] }) {
	const cols = ['id', 'board_id', 'name', 'position', 'created_by'];
	const vals = [id, board_id, name ?? '', position, createdBy ?? null];
	for (const k of ['description', 'status', 'priority', 'due_date', 'assignee_email']) {
		const v = fields?.[k];
		if (v == null || v === '') continue;
		if (k === 'status' && !STATUSES.includes(v)) continue;
		if (k === 'priority' && !PRIORITIES.includes(v)) continue;
		cols.push(k); vals.push(v);
	}
	const stmts = [
		db.prepare(`INSERT INTO tasks (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals),
	];
	for (const a of Array.isArray(associations) ? associations : []) {
		if (!ASSOC_KINDS.includes(a?.kind) || !a.ref_id) continue;
		stmts.push(
			db.prepare('INSERT INTO task_associations (id, task_id, kind, ref_id, ref_label) VALUES (?,?,?,?,?)')
				.bind(uid(), id, a.kind, String(a.ref_id), a.ref_label ?? null)
		);
	}
	return stmts;
}

async function nextPosition(db, board_id) {
	const pos = await db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE board_id = ?').bind(board_id).first();
	return pos?.p ?? 0;
}

// Optional fields + links go in with the task, so a task made from another
// tool (an event's Tasks section) is never left half-created.
export async function createTask(db, { board_id, name, createdBy, fields = {}, associations = [] }) {
	const id = uid();
	const position = await nextPosition(db, board_id);
	await db.batch(taskInsertStmts(db, { id, board_id, name, position, createdBy, fields, associations }));
	return id;
}

/**
 * Several tasks on one board in one go (a task template): all or nothing.
 * `items` = [{ name, due_date, assignee_email, priority, … }]; every task gets
 * the same `associations`.
 */
export async function createTasks(db, { board_id, items, createdBy, associations = [] }) {
	const start = await nextPosition(db, board_id);
	const ids = [], stmts = [];
	(items ?? []).forEach((it, i) => {
		const id = uid();
		ids.push(id);
		stmts.push(...taskInsertStmts(db, { id, board_id, name: String(it?.name ?? '').trim(), position: start + i, createdBy, fields: it, associations }));
	});
	if (stmts.length) await db.batch(stmts);
	return ids;
}

export async function updateTask(db, id, patch) {
	const allowed = ['name', 'description', 'status', 'priority', 'due_date', 'assignee_email', 'position', 'board_id'];
	const fields = [], values = [];
	for (const k of allowed) if (k in patch) { fields.push(`${k} = ?`); values.push(patch[k] ?? null); }
	if (!fields.length) return;
	fields.push(`updated_at = datetime('now')`);
	values.push(id);
	await db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).bind(...values).run();
}

export async function deleteTask(db, id) {
	await db.batch([
		db.prepare('DELETE FROM task_associations WHERE task_id = ?').bind(id),
		db.prepare('DELETE FROM task_updates WHERE task_id = ?').bind(id),
		db.prepare('DELETE FROM tasks WHERE id = ?').bind(id),
	]);
}

// ── Updates (comment feed) ─────────────────────────────────────────────────────

export async function listUpdates(db, taskId) {
	const rows = await db.prepare('SELECT * FROM task_updates WHERE task_id = ? ORDER BY created_at ASC').bind(taskId).all();
	return rows.results ?? [];
}

export async function addUpdate(db, taskId, { author, body }) {
	const id = uid();
	await db.prepare('INSERT INTO task_updates (id, task_id, author_email, body) VALUES (?,?,?,?)')
		.bind(id, taskId, author ?? null, body).run();
	return id;
}

// ── Associations ─────────────────────────────────────────────────────────────

export async function addAssociation(db, taskId, { kind, ref_id, ref_label }) {
	const id = uid();
	await db.prepare('INSERT INTO task_associations (id, task_id, kind, ref_id, ref_label) VALUES (?,?,?,?,?)')
		.bind(id, taskId, kind, String(ref_id), ref_label ?? null).run();
	return id;
}

export async function removeAssociation(db, assocId) {
	await db.prepare('DELETE FROM task_associations WHERE id = ?').bind(assocId).run();
}

// ── Tasks linked to events ────────────────────────────────────────────────────
// Tasks on archived boards are left out, as they are in the Tasks tool.

const EVENT_TASKS = `SELECT task_id FROM task_associations WHERE kind = 'event' AND ref_id = ?`;

/** Tasks linked to one event: open ones first (soonest due date on top), done last. */
export async function listTasksForEvent(db, eventId) {
	const rows = await db.prepare(
		`SELECT t.*, b.name AS board_name
		 FROM tasks t JOIN task_boards b ON b.id = t.board_id AND b.archived = 0
		 WHERE t.id IN (${EVENT_TASKS})
		 ORDER BY t.status = 'done', t.due_date IS NULL, t.due_date ASC, t.created_at ASC`
	).bind(String(eventId)).all();
	return rows.results ?? [];
}

/**
 * Task counts per event: { [eventId]: { total, open, overdue } }.
 * `today` is YYYY-MM-DD; an open task with an earlier due date is overdue.
 */
export async function eventTaskCounts(db, today) {
	const rows = await db.prepare(
		`SELECT a.ref_id AS event_id,
		        COUNT(DISTINCT t.id) AS total,
		        COUNT(DISTINCT CASE WHEN t.status <> 'done' THEN t.id END) AS open,
		        COUNT(DISTINCT CASE WHEN t.status <> 'done' AND t.due_date IS NOT NULL AND t.due_date < ? THEN t.id END) AS overdue
		 FROM task_associations a
		 JOIN tasks t ON t.id = a.task_id
		 JOIN task_boards b ON b.id = t.board_id AND b.archived = 0
		 WHERE a.kind = 'event'
		 GROUP BY a.ref_id`
	).bind(today).all();
	/** @type {Record<string, {total:number, open:number, overdue:number}>} */
	const out = {};
	for (const r of rows.results ?? []) out[r.event_id] = { total: r.total, open: r.open, overdue: r.overdue };
	return out;
}

// ── Customer search (SALES_DB) ─────────────────────────────────────────────────
// Customers are companies derived from the HubSpot deal mirror; one row per deal,
// so group by company_id. Admin-only tool, so no owner scoping is applied.

export async function searchCustomerAssoc(salesDb, q) {
	const like = `%${q.toLowerCase()}%`;
	const rows = await salesDb.prepare(
		`SELECT COALESCE(company_id, 'none') AS id, company_name AS name, MAX(owner_name) AS owner
		 FROM sales_deals
		 WHERE company_name IS NOT NULL AND company_name <> '' AND lower(company_name) LIKE ?
		 GROUP BY company_id
		 ORDER BY name COLLATE NOCASE
		 LIMIT 20`
	).bind(like).all();
	return rows.results ?? [];
}

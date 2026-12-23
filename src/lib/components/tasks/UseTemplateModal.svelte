<script>
	/**
	 * "Use template" dialog. Step 1 asks for key + date (with a live sample of
	 * the tasks), step 2 lets the user adjust the tasks before they are created.
	 *
	 * @type {{
	 *   templates: any[], templateId?: string | null,
	 *   boards: { id: string, name: string }[], users: { email: string, name: string }[],
	 *   prefill?: { key?: string, date?: string },
	 *   associations?: { kind: string, ref_id: string, ref_label?: string }[],
	 *   onclose: () => void, oncreated: (r: { count: number, board_id: string }) => void
	 * }}
	 */
	let { templates, templateId = null, boards, users, prefill = {}, associations = [], onclose, oncreated } = $props();

	import { addDays, fmtDate, offsetLabel, fillName, usesKey } from '$lib/taskTemplates.js';

	const PRIORITY = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['critical', 'Critical']];

	let tplId = $state(templateId ?? templates[0]?.id ?? '');
	const tpl = $derived(templates.find((t) => t.id === tplId) ?? null);
	let key = $state(prefill.key ?? '');
	let date = $state(prefill.date ?? '');
	let boardId = $state('');
	// Follow the template's default board until the user picks another.
	let boardTouched = false;
	$effect(() => {
		if (boardTouched) return;
		boardId = boards.some((b) => b.id === tpl?.board_id) ? tpl.board_id : (boards[0]?.id ?? '');
	});

	const needsKey = $derived(usesKey(tpl));
	const sample = $derived(
		(tpl?.items ?? []).map((i) => ({ name: fillName(i.name, key, date), due: addDays(date, i.offset_days), offset: i.offset_days, assignee_email: i.assignee_email }))
	);
	const canNext = $derived(!!tpl && tpl.items.length > 0 && !!date && !!boardId && (!needsKey || !!key.trim()));
	const userName = (email) => users.find((u) => u.email === email)?.name ?? (email ?? '');

	// Step 2: the tasks to create, editable.
	let step = $state(1);
	let rows = $state(/** @type {any[]} */ ([]));
	let saving = $state(false);
	let rid = 0;

	function next() {
		if (!canNext) return;
		rows = tpl.items.map((i) => ({
			rid: ++rid,
			name: fillName(i.name, key, date),
			due_date: addDays(date, i.offset_days),
			assignee_email: i.assignee_email ?? '',
			priority: i.priority ?? 'medium',
		}));
		step = 2;
	}
	function addRow() { rows.push({ rid: ++rid, name: '', due_date: date, assignee_email: '', priority: 'medium' }); }
	const ready = $derived(rows.filter((r) => r.name.trim()));

	async function create() {
		if (saving || !ready.length) return;
		saving = true;
		try {
			const res = await fetch('/api/tasks/bulk', {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					board_id: boardId,
					tasks: ready.map((r) => ({ name: r.name.trim(), due_date: r.due_date || null, assignee_email: r.assignee_email || null, priority: r.priority })),
					associations,
				}),
			});
			const out = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(out.message ?? 'Could not create the tasks');
			oncreated({ count: out.ids?.length ?? ready.length, board_id: boardId });
		} catch (e) { alert(e instanceof Error ? e.message : String(e)); } finally { saving = false; }
	}
	function close() { if (!saving) onclose(); }
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') close(); }} />

<div class="ut-overlay" onclick={close} role="presentation">
	<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
	<div class="ut-modal" class:wide={step === 2} onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Use template" tabindex="-1">
		<button type="button" class="ut-x" onclick={close} aria-label="Close">✕</button>

		{#if step === 1}
			<form onsubmit={(e) => { e.preventDefault(); next(); }}>
				<h3 class="ut-title">{templateId && tpl ? tpl.name : 'Use template'}</h3>
				<div class="ut-grid">
					{#if !templateId}
						<label class="ut-fld span2"><span>Template</span>
							<select bind:value={tplId}>
								{#each templates as t (t.id)}<option value={t.id}>{t.name}</option>{/each}
							</select>
						</label>
					{/if}
					<label class="ut-fld span2"><span>Key</span>
						<!-- svelte-ignore a11y_autofocus -->
						<input bind:value={key} autofocus placeholder="Replaces [key]" />
					</label>
					<label class="ut-fld"><span>Date</span><input type="date" bind:value={date} /></label>
					<label class="ut-fld"><span>Board</span>
						<select bind:value={boardId} onchange={() => (boardTouched = true)}>
							{#each boards as b (b.id)}<option value={b.id}>{b.name}</option>{/each}
						</select>
					</label>
				</div>

				<div class="ut-sample">
					{#if sample.length === 0}
						<p class="ut-empty">This template has no tasks.</p>
					{:else}
						{#each sample as s}
							<div class="ut-srow">
								<span class="ut-sname">{s.name || 'Untitled task'}</span>
								<span class="ut-sdue">{s.due ? fmtDate(s.due) : offsetLabel(s.offset)}</span>
								<span class="ut-swho">{s.assignee_email ? userName(s.assignee_email) : '—'}</span>
							</div>
						{/each}
					{/if}
				</div>

				<div class="ut-foot">
					<button type="button" class="ut-btn" onclick={close}>Cancel</button>
					<button type="submit" class="ut-btn primary" disabled={!canNext}>OK</button>
				</div>
			</form>
		{:else}
			<h3 class="ut-title">{tpl?.name ?? 'Tasks'}</h3>
			<table class="ut-table">
				<thead><tr><th>Task</th><th>Due date</th><th>Assignee</th><th>Priority</th><th></th></tr></thead>
				<tbody>
					{#each rows as r, i (r.rid)}
						<tr>
							<td class="c-name"><input bind:value={r.name} placeholder="Task" /></td>
							<td class="c-due"><input type="date" bind:value={r.due_date} /></td>
							<td class="c-who">
								<select bind:value={r.assignee_email}>
									<option value="">Unassigned</option>
									{#each users as u (u.email)}<option value={u.email}>{u.name}</option>{/each}
								</select>
							</td>
							<td class="c-prio">
								<select bind:value={r.priority}>
									{#each PRIORITY as [v, label]}<option value={v}>{label}</option>{/each}
								</select>
							</td>
							<td class="c-del"><button type="button" class="ut-del" onclick={() => rows.splice(i, 1)} aria-label="Remove task">✕</button></td>
						</tr>
					{/each}
				</tbody>
			</table>
			<button type="button" class="ut-add" onclick={addRow}>+ Add task</button>

			<div class="ut-foot">
				<button type="button" class="ut-btn" onclick={() => (step = 1)} disabled={saving}>Back</button>
				<span class="ut-spacer"></span>
				<button type="button" class="ut-btn" onclick={close} disabled={saving}>Cancel</button>
				<button type="button" class="ut-btn primary" onclick={create} disabled={saving || ready.length === 0}>
					{saving ? 'Creating…' : `Create ${ready.length} task${ready.length === 1 ? '' : 's'}`}
				</button>
			</div>
		{/if}
	</div>
</div>

<style>
	.ut-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; padding: 20px; z-index: 300; }
	.ut-modal { position: relative; background: white; border-radius: 16px; padding: 24px; max-width: 560px; width: 100%; max-height: 88vh; overflow-y: auto; box-shadow: 0 20px 60px rgba(0,0,0,0.25); outline: none; }
	.ut-modal.wide { max-width: 900px; }
	.ut-x { position: absolute; top: 14px; right: 14px; width: 32px; height: 32px; border: none; background: #F4F4F5; border-radius: 8px; font-size: 15px; color: #52525B; cursor: pointer; }
	.ut-title { font-size: 18px; font-weight: 700; margin: 0 0 16px; padding-right: 40px; color: #18181B; }
	.ut-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
	.ut-fld { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
	.ut-fld.span2 { grid-column: 1 / -1; }
	.ut-fld span { font-size: 12px; font-weight: 600; color: #71717A; }
	input, select { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--border, #E4E4E7); border-radius: 8px; font-size: 13px; font-family: inherit; color: #18181B; background: white; outline: none; }
	input:focus, select:focus { border-color: #A1A1AA; }

	.ut-sample { margin-top: 16px; border: 1px solid var(--border, #E4E4E7); border-radius: 10px; background: #FAFAFA; overflow: hidden; }
	.ut-srow { display: grid; grid-template-columns: 1fr 120px 110px; gap: 12px; align-items: center; padding: 9px 12px; font-size: 13px; border-bottom: 1px solid #F0F0F2; }
	.ut-srow:last-child { border-bottom: none; }
	.ut-sname { font-weight: 600; color: #18181B; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.ut-sdue { color: #52525B; white-space: nowrap; }
	.ut-swho { color: #71717A; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.ut-empty { margin: 0; padding: 12px; font-size: 13px; color: #A1A1AA; }

	.ut-table { width: 100%; border-collapse: collapse; }
	.ut-table th { text-align: left; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; color: #A1A1AA; padding: 0 4px 6px; }
	.ut-table td { padding: 4px; vertical-align: middle; }
	.c-due { width: 150px; } .c-who { width: 160px; } .c-prio { width: 120px; } .c-del { width: 32px; }
	.ut-del { width: 28px; height: 28px; border: none; background: none; border-radius: 6px; color: #A1A1AA; cursor: pointer; }
	.ut-del:hover { background: #FEF2F2; color: #dc2626; }
	.ut-add { margin: 6px 4px 0; border: none; background: none; padding: 6px 0; font-family: inherit; font-size: 13px; font-weight: 600; color: #F57832; cursor: pointer; }

	.ut-foot { display: flex; justify-content: flex-end; align-items: center; gap: 8px; margin-top: 18px; }
	.ut-spacer { flex: 1; }
	.ut-btn { display: inline-flex; align-items: center; padding: 8px 14px; border: 1px solid var(--border, #E4E4E7); border-radius: 10px; background: white; font-size: 13px; font-weight: 600; font-family: inherit; color: #18181B; cursor: pointer; }
	.ut-btn:hover:not(:disabled) { background: #FAFAFA; }
	.ut-btn:disabled { opacity: 0.5; cursor: default; }
	.ut-btn.primary { background: #F57832; color: white; border-color: #F57832; }
	.ut-btn.primary:hover:not(:disabled) { background: #e26a26; }
</style>

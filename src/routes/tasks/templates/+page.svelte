<script>
	import AppNav from '$lib/components/AppNav.svelte';
	import UseTemplateModal from '$lib/components/tasks/UseTemplateModal.svelte';
	import { goto } from '$app/navigation';
	import { tick } from 'svelte';

	let { data } = $props();

	const PRIORITY = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['critical', 'Critical']];

	// Saved templates (as on the server) + a working copy of the selected one.
	let templates = $state(structuredClone(data.templates ?? []));
	let selId = $state(templates[0]?.id ?? null);
	let edit = $state(/** @type {any} */ (null));
	let busy = $state(false);
	let savedFlash = $state(false);
	let nameEl = $state();
	let rid = 0;

	const saved = $derived(templates.find((t) => t.id === selId) ?? null);
	// Editor rows hold the offset as a number of days + a direction.
	const toEdit = (t) => ({
		name: t.name, board_id: t.board_id ?? '',
		items: t.items.map((i) => ({
			rid: ++rid, name: i.name, days: Math.abs(i.offset_days ?? 0), dir: (i.offset_days ?? 0) > 0 ? 'after' : 'before',
			assignee_email: i.assignee_email ?? '', priority: i.priority ?? 'medium',
		})),
	});
	const toSave = (e) => ({
		name: e.name.trim(), board_id: e.board_id || null,
		items: e.items.map((i) => ({
			name: i.name.trim(), offset_days: (Math.round(Math.abs(Number(i.days) || 0))) * (i.dir === 'after' ? 1 : -1),
			assignee_email: i.assignee_email || null, priority: i.priority,
		})),
	});
	const sig = (p) => JSON.stringify([p.name, p.board_id ?? null, p.items.map((i) => [i.name, i.offset_days || 0, i.assignee_email ?? null, i.priority])]);
	const dirty = $derived(!!edit && !!saved && sig(toSave(edit)) !== sig(saved));

	if (templates[0]) edit = toEdit(templates[0]);

	async function api(url, method, body) {
		const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
		const out = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(out.message ?? 'Request failed');
		return out;
	}
	const fail = (e) => alert(e instanceof Error ? e.message : String(e));

	async function save() {
		if (!edit || !saved || busy) return false;
		if (!edit.name.trim()) { alert('Give the template a name.'); return false; }
		busy = true;
		try {
			const payload = toSave(edit);
			const { items } = await api(`/api/tasks/templates/${saved.id}`, 'PUT', payload);
			Object.assign(saved, { name: payload.name, board_id: payload.board_id, items });
			savedFlash = true; setTimeout(() => (savedFlash = false), 1500);
			return true;
		} catch (e) { fail(e); return false; } finally { busy = false; }
	}

	// Switching template saves pending changes first.
	async function select(id) {
		if (id === selId) return;
		if (dirty && !(await save())) return;
		selId = id;
		const t = templates.find((x) => x.id === id);
		edit = t ? toEdit(t) : null;
	}

	async function addTemplate() {
		if (busy) return;
		if (dirty && !(await save())) return;
		busy = true;
		try {
			const t = await api('/api/tasks/templates', 'POST', { name: 'New template', board_id: data.boards[0]?.id ?? null });
			templates.push(t);
			selId = t.id; edit = toEdit(t);
			await tick(); nameEl?.focus(); nameEl?.select();
		} catch (e) { fail(e); } finally { busy = false; }
	}

	async function removeTemplate() {
		if (!saved || busy || !confirm(`Delete the template “${saved.name}”?`)) return;
		busy = true;
		try {
			const id = saved.id;
			await api(`/api/tasks/templates/${id}`, 'DELETE');
			templates = templates.filter((t) => t.id !== id);
			selId = templates[0]?.id ?? null;
			edit = templates[0] ? toEdit(templates[0]) : null;
		} catch (e) { fail(e); } finally { busy = false; }
	}

	function addItem() { edit.items.push({ rid: ++rid, name: '', days: 0, dir: 'before', assignee_email: '', priority: 'medium' }); }
	function moveItem(i, d) {
		const j = i + d;
		if (j < 0 || j >= edit.items.length) return;
		[edit.items[i], edit.items[j]] = [edit.items[j], edit.items[i]];
	}

	// ── Use template ────────────────────────────────────────────────────────────
	let using = $state(false);
	async function useTemplate() {
		if (dirty && !(await save())) return;
		using = true;
	}
	const usable = $derived(!!edit && edit.items.some((i) => i.name.trim()) && data.boards.length > 0);
</script>

<svelte:head><title>Task templates — Product Portal</title></svelte:head>

<div class="page">
	<AppNav active="tasks-templates" user={data.user} />

	<main>
		<div class="page-header">
			<h1 class="page-title">Task templates</h1>
			<button class="btn primary" onclick={addTemplate} disabled={busy}>+ New template</button>
		</div>

		{#if templates.length === 0}
			<p class="empty">No templates yet.</p>
		{:else}
			<div class="layout">
				<aside class="list">
					{#each templates as t (t.id)}
						<button class="tpl" class:active={t.id === selId} onclick={() => select(t.id)}>
							<span class="tpl-name">{t.name || 'Untitled template'}</span>
							<span class="tpl-count">{t.items.length}</span>
						</button>
					{/each}
				</aside>

				{#if edit && saved}
					<section class="card">
						<div class="card-head">
							<input class="name-input" bind:this={nameEl} bind:value={edit.name} placeholder="Template name" aria-label="Template name" />
							<label class="board-fld"><span>Board</span>
								<select bind:value={edit.board_id}>
									<option value="">—</option>
									{#each data.boards as b (b.id)}<option value={b.id}>{b.name}</option>{/each}
								</select>
							</label>
						</div>

						<table class="items">
							<thead><tr><th>Task</th><th colspan="2">Due</th><th>Assignee</th><th>Priority</th><th></th></tr></thead>
							<tbody>
								{#each edit.items as it, i (it.rid)}
									<tr>
										<td class="c-name"><input bind:value={it.name} placeholder="Newsletter about [key]" /></td>
										<td class="c-days"><input type="number" min="0" step="1" bind:value={it.days} aria-label="Days" /></td>
										<td class="c-dir">
											<select bind:value={it.dir} aria-label="Before or after the date">
												<option value="before">days before [date]</option>
												<option value="after">days after [date]</option>
											</select>
										</td>
										<td class="c-who">
											<select bind:value={it.assignee_email}>
												<option value="">Unassigned</option>
												{#each data.users as u (u.email)}<option value={u.email}>{u.name}</option>{/each}
											</select>
										</td>
										<td class="c-prio">
											<select bind:value={it.priority}>
												{#each PRIORITY as [v, label]}<option value={v}>{label}</option>{/each}
											</select>
										</td>
										<td class="c-act">
											<button class="ico" onclick={() => moveItem(i, -1)} disabled={i === 0} aria-label="Move up" title="Move up">↑</button>
											<button class="ico" onclick={() => moveItem(i, 1)} disabled={i === edit.items.length - 1} aria-label="Move down" title="Move down">↓</button>
											<button class="ico del" onclick={() => edit.items.splice(i, 1)} aria-label="Remove task" title="Remove">✕</button>
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
						<button class="add-item" onclick={addItem}>+ Add task</button>

						<div class="card-foot">
							<button class="btn danger" onclick={removeTemplate} disabled={busy}>Delete</button>
							<span class="spacer"></span>
							{#if savedFlash}<span class="flash">Saved ✓</span>{/if}
							<button class="btn" onclick={save} disabled={busy || !dirty}>Save</button>
							<button class="btn primary" onclick={useTemplate} disabled={busy || !usable}>Use template</button>
						</div>
					</section>
				{/if}
			</div>
		{/if}
	</main>
</div>

{#if using && saved}
	<UseTemplateModal
		templates={templates}
		templateId={saved.id}
		boards={data.boards}
		users={data.users}
		onclose={() => (using = false)}
		oncreated={({ board_id }) => goto(`/tasks?v=${board_id}`)}
	/>
{/if}

<style>
	.page { min-height: 100vh; display: flex; flex-direction: column; }
	main { flex: 1; width: 100%; max-width: 1280px; margin: 0 auto; padding: 24px 28px 80px; box-sizing: border-box; }
	.page-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
	.page-title { font-size: 22px; font-weight: 700; color: #18181B; margin: 0; }
	.empty { color: #A1A1AA; font-size: 13px; }

	.layout { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 18px; align-items: start; }
	.list { display: flex; flex-direction: column; gap: 4px; }
	.tpl { display: flex; align-items: center; gap: 8px; width: 100%; padding: 9px 12px; border: 1px solid transparent; border-radius: 10px; background: none; font-family: inherit; font-size: 13.5px; font-weight: 600; color: #3F3F46; text-align: left; cursor: pointer; }
	.tpl:hover { background: #F4F4F5; }
	.tpl.active { background: white; border-color: var(--border); color: #18181B; }
	.tpl-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.tpl-count { font-size: 11px; font-weight: 700; color: #71717A; background: #F4F4F5; border-radius: 100px; padding: 1px 8px; }

	.card { background: white; border: 1px solid var(--border); border-radius: 14px; padding: 18px; min-width: 0; }
	.card-head { display: flex; align-items: flex-end; gap: 14px; margin-bottom: 16px; }
	.name-input { flex: 1; font-size: 17px; font-weight: 700; }
	.board-fld { display: flex; flex-direction: column; gap: 4px; width: 200px; }
	.board-fld span { font-size: 12px; font-weight: 600; color: #71717A; }

	input, select { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; font-size: 13px; font-family: inherit; color: #18181B; background: white; outline: none; }
	input:focus, select:focus { border-color: #A1A1AA; }

	.items { width: 100%; border-collapse: collapse; }
	.items th { text-align: left; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; color: #A1A1AA; padding: 0 4px 6px; }
	.items td { padding: 4px; vertical-align: middle; }
	.c-days { width: 72px; } .c-dir { width: 176px; } .c-who { width: 160px; } .c-prio { width: 116px; }
	.c-act { width: 92px; white-space: nowrap; text-align: right; }
	.ico { width: 26px; height: 28px; border: none; background: none; border-radius: 6px; color: #A1A1AA; font-size: 13px; cursor: pointer; }
	.ico:hover:not(:disabled) { background: #F4F4F5; color: #18181B; }
	.ico:disabled { opacity: 0.35; cursor: default; }
	.ico.del:hover { background: #FEF2F2; color: #dc2626; }
	.add-item { margin: 6px 4px 0; border: none; background: none; padding: 6px 0; font-family: inherit; font-size: 13px; font-weight: 600; color: #F57832; cursor: pointer; }

	.card-foot { display: flex; align-items: center; gap: 8px; margin-top: 18px; padding-top: 16px; border-top: 1px solid #F4F4F5; }
	.spacer { flex: 1; }
	.flash { font-size: 12px; color: #16a34a; font-weight: 600; }
	.btn { display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; border: 1px solid var(--border); border-radius: 10px; background: white; font-size: 13px; font-weight: 600; font-family: inherit; color: #18181B; cursor: pointer; }
	.btn:hover:not(:disabled) { background: #FAFAFA; }
	.btn:disabled { opacity: 0.5; cursor: default; }
	.btn.primary { background: #F57832; color: white; border-color: #F57832; }
	.btn.primary:hover:not(:disabled) { background: #e26a26; }
	.btn.danger { color: #dc2626; }

	@media (max-width: 900px) {
		.layout { grid-template-columns: 1fr; }
	}
</style>

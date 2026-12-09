<script>
	import { enhance, applyAction } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import AppNav from '$lib/components/AppNav.svelte';

	let { data } = $props();

	// ── Header: rename / delete ───────────────────────────────────────────
	let editingName = $state(false);
	let nameDraft = $state('');

	// ── Table: filter + sort ──────────────────────────────────────────────
	let onlyIncomplete = $state(false);
	let filterQ = $state('');
	let sortKey = $state('');   // '' = order added
	let sortDir = $state(1);

	const COLS = [
		{ key: 'has_3d', label: '3D Box', kind: 'check' },
		{ key: 'has_flat', label: 'Flat Front', kind: 'check' },
		{ key: 'content_count', label: 'Content', kind: 'count' },
		{ key: 'people_count', label: 'People Playing', kind: 'count' },
		{ key: 'category_count', label: 'Categories', kind: 'count' },
	];
	const missingOf = (key) => data.rows.filter((r) => r.sheet_id && !r[key]).length;
	const doneCells = $derived(data.rows.reduce((n, r) => n + r.done_cells, 0));
	const totalCells = $derived(data.rows.length * COLS.length);
	const pct = $derived(totalCells ? Math.round((doneCells / totalCells) * 100) : 0);

	function sortBy(key) {
		if (sortKey === key) sortDir = -sortDir;
		else { sortKey = key; sortDir = 1; }
	}
	const rows = $derived.by(() => {
		const q = filterQ.trim().toLowerCase();
		let r = data.rows.filter((x) => (!onlyIncomplete || !x.complete) && (!q || x.sku.toLowerCase().includes(q) || x.name.toLowerCase().includes(q)));
		if (sortKey) {
			r = [...r].sort((a, b) => {
				const va = a[sortKey], vb = b[sortKey];
				const c = typeof va === 'string' ? va.localeCompare(vb, 'en', { numeric: true, sensitivity: 'base' }) : Number(va) - Number(vb);
				return c * sortDir;
			});
		}
		return r;
	});

	// ── Add products panel ────────────────────────────────────────────────
	let addOpen = $state(false);
	let mode = $state('filter'); // 'filter' | 'paste'
	let publisher = $state('');
	let seriesId = $state('');
	let includeBarred = $state(false);
	let finding = $state(false);
	let adding = $state(false);
	/** @type {{ matches: { sku: string, name: string, barred: boolean }[], notFound: string[] } | null} */
	let found = $state(null);
	/** @type {Set<string>} */
	let picked = $state(new Set());
	let addError = $state('');
	let flash = $state('');

	const seriesOptions = $derived(publisher ? data.options.series.filter((s) => s.publisher === publisher) : data.options.series);
	const inList = $derived(new Set(data.rows.map((r) => r.sku.toLowerCase())));
	const newMatches = $derived(found ? found.matches.filter((m) => !inList.has(m.sku.toLowerCase())) : []);

	function onPublisher() {
		if (seriesId && !seriesOptions.some((s) => s.id === seriesId)) seriesId = '';
	}
	function togglePick(sku) {
		const n = new Set(picked);
		n.has(sku) ? n.delete(sku) : n.add(sku);
		picked = n;
	}
	function pickAll(on) { picked = new Set(on ? newMatches.map((m) => m.sku) : []); }

	const findEnhance = () => {
		finding = true; addError = '';
		return async ({ result }) => {
			finding = false;
			if (result.type === 'success') {
				found = result.data.found;
				picked = new Set(found.matches.filter((m) => !inList.has(m.sku.toLowerCase())).map((m) => m.sku));
			} else if (result.type === 'failure') addError = result.data?.error ?? 'Could not search.';
			else await applyAction(result);
		};
	};
	const addEnhance = () => {
		adding = true;
		return async ({ result }) => {
			adding = false;
			if (result.type === 'success') {
				flash = `Added ${result.data.added} product${result.data.added === 1 ? '' : 's'}`;
				setTimeout(() => (flash = ''), 3000);
				await invalidateAll();
				picked = new Set();
			} else await applyAction(result);
		};
	};
	const quiet = () => async ({ result }) => {
		if (result.type === 'success') { editingName = false; await invalidateAll(); }
		else await applyAction(result);
	};
	const thumb = (k) => `/api/img/${k}?size=300`;
</script>

<svelte:head><title>{data.list.name} — Todo Lists</title></svelte:head>

<div class="page">
	<AppNav active="sheets" user={data.user} />

	<main>
		<div class="page-header">
			<div class="title-row">
				<a class="back" href="/sheets/todo">← Todo Lists</a>
				{#if editingName}
					<form method="POST" action="?/rename" class="rename" use:enhance={quiet}>
						<!-- svelte-ignore a11y_autofocus -->
						<input name="name" bind:value={nameDraft} maxlength="120" required autofocus onkeydown={(e) => e.key === 'Escape' && (editingName = false)} />
						<button class="btn-primary sm">Save</button>
						<button type="button" class="btn-ghost sm" onclick={() => (editingName = false)}>Cancel</button>
					</form>
				{:else}
					<h1 class="page-title">
						<button class="name-btn" title="Rename" onclick={() => { nameDraft = data.list.name; editingName = true; }}>{data.list.name}</button>
					</h1>
				{/if}
				<span class="progress" title="{doneCells} of {totalCells} done">
					<span class="bar"><span class="fill" class:full={totalCells && doneCells === totalCells} style="width:{pct}%"></span></span>
					{pct}%
				</span>
			</div>
			<div class="header-right">
				<button class="btn-primary" class:on={addOpen} onclick={() => (addOpen = !addOpen)}>+ Add products</button>
				<form method="POST" action="?/delete" use:enhance={({ cancel }) => { if (!confirm(`Delete the list "${data.list.name}"? The products themselves are not touched.`)) cancel(); }}>
					<button class="btn-icon danger" title="Delete list" aria-label="Delete list">
						<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>
					</button>
				</form>
			</div>
		</div>

		{#if addOpen}
			<section class="add-panel">
				<div class="tabs">
					<button class:active={mode === 'filter'} onclick={() => { mode = 'filter'; found = null; }}>Filter</button>
					<button class:active={mode === 'paste'} onclick={() => { mode = 'paste'; found = null; }}>Paste SKUs</button>
				</div>
				<form method="POST" action="?/find" class="find-form" use:enhance={findEnhance}>
					{#if mode === 'filter'}
						<select name="publisher" bind:value={publisher} onchange={onPublisher}>
							<option value="">Any publisher</option>
							{#each data.options.publishers as p}<option value={p}>{p}</option>{/each}
						</select>
						<select name="series" bind:value={seriesId}>
							<option value="">Any series</option>
							{#each seriesOptions as s}<option value={s.id}>{publisher ? s.name : `${s.name} (${s.publisher})`}</option>{/each}
						</select>
						<input name="q" type="search" placeholder="Name or SKU contains…" maxlength="100" />
						<label class="chk"><input type="checkbox" name="barred" value="1" bind:checked={includeBarred} /> Include barred</label>
					{:else}
						<textarea name="skus" rows="4" placeholder="One SKU per line"></textarea>
					{/if}
					<button class="btn-primary" disabled={finding}>{finding ? 'Finding…' : 'Find'}</button>
				</form>
				{#if addError}<p class="error">{addError}</p>{/if}

				{#if found}
					<div class="results">
						<div class="results-head">
							<span>{found.matches.length} found{#if found.matches.length !== newMatches.length} · {found.matches.length - newMatches.length} already in list{/if}</span>
							{#if newMatches.length}
								<button class="link" onclick={() => pickAll(picked.size !== newMatches.length)}>{picked.size === newMatches.length ? 'Select none' : 'Select all'}</button>
							{/if}
							<form method="POST" action="?/add" use:enhance={addEnhance} class="add-form">
								{#each [...picked] as s}<input type="hidden" name="sku" value={s} />{/each}
								<button class="btn-primary" disabled={adding || picked.size === 0}>{adding ? 'Adding…' : `Add ${picked.size}`}</button>
							</form>
						</div>
						{#if found.notFound.length}
							<p class="not-found">No sheet for: {found.notFound.join(', ')}</p>
						{/if}
						<div class="result-list">
							{#each found.matches as m (m.sku)}
								{@const already = inList.has(m.sku.toLowerCase())}
								<label class="result" class:already>
									<input type="checkbox" checked={already || picked.has(m.sku)} disabled={already} onchange={() => togglePick(m.sku)} />
									<span class="sku">{m.sku}</span>
									<span class="rname">{m.name}</span>
									{#if m.barred}<span class="tag">Barred</span>{/if}
									{#if already}<span class="tag ok">In list</span>{/if}
								</label>
							{/each}
						</div>
					</div>
				{/if}
			</section>
		{/if}
		{#if flash}<div class="flash">{flash}</div>{/if}

		{#if data.rows.length === 0}
			<div class="empty"><p class="empty-title">No products in this list yet</p></div>
		{:else}
			<div class="table-tools">
				<input type="search" class="filter-q" placeholder="Search in list…" bind:value={filterQ} />
				<label class="chk"><input type="checkbox" bind:checked={onlyIncomplete} /> Only incomplete</label>
				<span class="shown">{rows.length} shown</span>
			</div>
			<div class="table-wrap">
				<table>
					<thead>
						<tr>
							<th class="th-thumb"></th>
							<th><button class="sort" class:on={sortKey === 'sku'} onclick={() => sortBy('sku')}>SKU</button></th>
							<th class="th-name"><button class="sort" class:on={sortKey === 'name'} onclick={() => sortBy('name')}>Name</button></th>
							{#each COLS as c}
								<th class="c">
									<button class="sort" class:on={sortKey === c.key} onclick={() => sortBy(c.key)}>{c.label}</button>
									{#if missingOf(c.key)}<span class="miss-n" title="{missingOf(c.key)} missing">{missingOf(c.key)}</span>{/if}
								</th>
							{/each}
							<th class="th-x"></th>
						</tr>
					</thead>
					<tbody>
						{#each rows as r (r.sku)}
							<tr class:done={r.complete} class:nosheet={!r.sheet_id}>
								<td class="td-thumb">
									{#if r.thumb_key}<img src={thumb(r.thumb_key)} alt="" loading="lazy" />{:else}<span class="no-img"></span>{/if}
								</td>
								<td class="sku">{r.sku}</td>
								<td class="td-name">
									{#if r.sheet_id}
										<a href="/sheet/{r.sheet_id}" target="_blank" rel="noopener">{r.name || '(untitled)'}</a>
										{#if r.barred}<span class="tag">Barred</span>{/if}
									{:else}
										<span class="muted">No sheet</span>
									{/if}
								</td>
								{#each COLS as c}
									<td class="c">
										{#if !r.sheet_id}
											<span class="muted">–</span>
										{:else if c.kind === 'check'}
											{#if r[c.key]}
												<span class="yes" aria-label="Yes"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg></span>
											{:else}
												<span class="no" aria-label="Missing"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></span>
											{/if}
										{:else}
											<span class="count" class:zero={!r[c.key]}>{r[c.key]}</span>
										{/if}
									</td>
								{/each}
								<td class="td-x">
									<form method="POST" action="?/remove" use:enhance={quiet}>
										<input type="hidden" name="sku" value={r.sku} />
										<button class="x" title="Remove from list" aria-label="Remove {r.sku} from list">×</button>
									</form>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</main>
</div>

<style>
	.page { min-height: 100vh; display: flex; flex-direction: column; }
	main { flex: 1; max-width: 1200px; margin: 0 auto; width: 100%; padding: 32px 28px 80px; }

	.page-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
	.title-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; min-width: 0; }
	.header-right { display: flex; align-items: center; gap: 8px; }
	.back { font-size: 13px; color: #6D5BD0; text-decoration: none; font-weight: 600; }
	.back:hover { text-decoration: underline; }
	.page-title { font-size: 18px; font-weight: 700; color: #18181B; letter-spacing: -0.3px; }
	.name-btn { all: unset; cursor: text; border-radius: 6px; padding: 2px 6px; margin: -2px -6px; }
	.name-btn:hover { background: #f4f4f5; }
	.rename { display: flex; gap: 6px; align-items: center; }
	.rename input { font: inherit; font-size: 15px; font-weight: 600; padding: 5px 10px; border: 1px solid var(--border); border-radius: 8px; width: 280px; }

	.progress { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; color: #52525B; font-variant-numeric: tabular-nums; }
	.bar { width: 110px; height: 8px; border-radius: 100px; background: #f4f4f5; overflow: hidden; }
	.fill { display: block; height: 100%; background: var(--accent); border-radius: 100px; }
	.fill.full { background: #16a34a; }

	.btn-primary { padding: 8px 16px; border-radius: 100px; border: 1px solid var(--accent); background: var(--accent); color: #fff; font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; white-space: nowrap; }
	.btn-primary:hover { background: var(--accent-hover); }
	.btn-primary:disabled { opacity: 0.55; cursor: default; }
	.btn-primary.on { background: #fff; color: #B15A12; }
	.btn-primary.sm, .btn-ghost.sm { padding: 5px 12px; font-size: 12px; }
	.btn-ghost { padding: 8px 14px; border-radius: 100px; border: 1px solid var(--border); background: #fff; font: inherit; font-size: 13px; cursor: pointer; }
	.btn-icon { display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 100px; border: 1px solid var(--border); background: #fff; color: #52525B; cursor: pointer; }
	.btn-icon.danger:hover { color: var(--danger); border-color: var(--danger); }
	.error { color: var(--danger); font-size: 13px; margin-top: 8px; }
	.link { all: unset; color: #6D5BD0; font-weight: 600; cursor: pointer; font-size: 12.5px; }

	/* Add panel */
	.add-panel { background: #fff; border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow); padding: 14px 18px 16px; margin-bottom: 18px; }
	.tabs { display: flex; gap: 4px; margin-bottom: 12px; }
	.tabs button { border: none; background: none; font: inherit; font-size: 13px; font-weight: 600; color: #71717A; padding: 5px 12px; border-radius: 100px; cursor: pointer; }
	.tabs button.active { background: #FFF1E6; color: #B15A12; }
	.find-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
	.find-form select, .find-form input[type='search'] { padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 13px; background: #fff; max-width: 260px; }
	.find-form input[type='search'] { width: 220px; }
	.find-form textarea { flex: 1; min-width: 260px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 13px; font-family: ui-monospace, monospace; resize: vertical; }
	.chk { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #52525B; cursor: pointer; }

	.results { margin-top: 14px; border-top: 1px solid var(--border); padding-top: 12px; }
	.results-head { display: flex; align-items: center; gap: 14px; font-size: 13px; color: #52525B; font-weight: 600; margin-bottom: 8px; }
	.add-form { margin-left: auto; }
	.not-found { font-size: 12.5px; color: var(--danger); margin-bottom: 8px; }
	.result-list { max-height: 320px; overflow-y: auto; border: 1px solid #f0ebe0; border-radius: 10px; }
	.result { display: flex; align-items: center; gap: 10px; padding: 6px 12px; font-size: 13px; cursor: pointer; border-bottom: 1px solid #f7f3ea; }
	.result:last-child { border-bottom: none; }
	.result:hover { background: #fffaf3; }
	.result.already { opacity: 0.55; cursor: default; }
	.result .sku { min-width: 110px; }
	.rname { flex: 1; color: #18181B; }
	.tag { font-size: 10.5px; font-weight: 700; padding: 1px 7px; border-radius: 100px; background: #f4f4f5; color: #71717A; margin-left: 6px; }
	.tag.ok { background: #e6f4ea; color: #16843f; }

	.flash { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: #18181B; color: #fff; font-size: 13px; font-weight: 600; padding: 9px 18px; border-radius: 100px; z-index: 50; }

	.empty { text-align: center; padding: 80px 24px; }
	.empty-title { font-size: 15px; font-weight: 700; color: #71717A; }

	/* Table */
	.table-tools { display: flex; align-items: center; gap: 16px; margin-bottom: 10px; }
	.filter-q { padding: 7px 12px; border: 1px solid var(--border); border-radius: 100px; font: inherit; font-size: 13px; width: 240px; background: #fff; }
	.shown { font-size: 12px; color: #A1A1AA; margin-left: auto; }
	.table-wrap { background: #fff; border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow); overflow-x: auto; }
	table { width: 100%; border-collapse: collapse; font-size: 13px; }
	thead th { position: sticky; top: 0; background: #FFFBF4; text-align: left; font-size: 11.5px; font-weight: 700; color: #71717A; text-transform: uppercase; letter-spacing: 0.3px; padding: 10px 12px; border-bottom: 1px solid var(--border); white-space: nowrap; }
	th.c, td.c { text-align: center; }
	.sort { all: unset; cursor: pointer; }
	.sort:hover, .sort.on { color: #B15A12; }
	.miss-n { display: inline-block; margin-left: 5px; font-size: 10px; font-weight: 800; color: #fff; background: #ef4444; border-radius: 100px; padding: 0 6px; line-height: 15px; vertical-align: 1px; }
	tbody td { padding: 6px 12px; border-bottom: 1px solid #f7f3ea; vertical-align: middle; }
	tbody tr:last-child td { border-bottom: none; }
	tbody tr:hover { background: #fffaf3; }
	tr.done { background: #f6fcf7; }
	.td-thumb, .th-thumb { width: 52px; padding-right: 0; }
	.td-thumb img { width: 40px; height: 40px; object-fit: contain; display: block; }
	.no-img { display: block; width: 40px; height: 40px; border-radius: 6px; background: #f4f4f5; }
	.sku { font-size: 11.5px; font-weight: 600; color: #71717A; letter-spacing: 0.3px; white-space: nowrap; font-variant-numeric: tabular-nums; }
	.td-name a { color: #18181B; font-weight: 600; text-decoration: none; }
	.td-name a:hover { color: #B15A12; text-decoration: underline; }
	.muted { color: #A1A1AA; font-style: italic; }
	.yes { display: inline-flex; width: 24px; height: 24px; align-items: center; justify-content: center; border-radius: 100px; background: #dcfce7; color: #16a34a; }
	.no { display: inline-flex; width: 24px; height: 24px; align-items: center; justify-content: center; border-radius: 100px; background: #fee2e2; color: #dc2626; }
	.count { display: inline-block; min-width: 26px; padding: 2px 8px; border-radius: 100px; background: #dcfce7; color: #15803d; font-weight: 700; font-variant-numeric: tabular-nums; }
	.count.zero { background: #fee2e2; color: #dc2626; }
	.td-x, .th-x { width: 36px; text-align: right; }
	.x { all: unset; cursor: pointer; font-size: 18px; line-height: 1; color: #C4C4C8; padding: 2px 6px; border-radius: 6px; }
	.x:hover { color: var(--danger); background: #fee2e2; }
</style>

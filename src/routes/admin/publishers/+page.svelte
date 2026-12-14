<script>
	import AppNav from '$lib/components/AppNav.svelte';
	import { invalidateAll } from '$app/navigation';

	let { data } = $props();

	const numFmt = new Intl.NumberFormat('da-DK');
	const dkkFmt = (n) => numFmt.format(Math.round(n ?? 0)) + ' kr';

	let search = $state('');
	/** Publishers whose full prefix list is shown. @type {Record<string, boolean>} */
	let expanded = $state({});
	let resolving = $state(false);
	let resolvedMsg = $state('');

	const filtered = $derived(
		search.trim()
			? data.publishers.filter((p) =>
				p.name.toLowerCase().includes(search.trim().toLowerCase()) ||
				p.prefixes.some((x) => x.prefix.toLowerCase().includes(search.trim().toLowerCase())))
			: data.publishers
	);

	// ── Webshop market licences (per publisher) ──────────────────────────────────
	let pubMarkets = $state({ ...(data.marketsByPublisher ?? {}) });
	async function toggleMarket(pub, m) {
		const before = pubMarkets[pub] ?? [];
		const cur = new Set(before);
		const on = !cur.has(m);
		if (on) cur.add(m); else cur.delete(m);
		pubMarkets = { ...pubMarkets, [pub]: data.markets.filter((x) => cur.has(x)) }; // canonical order
		// Sends just this one switch (not the whole list), so quick clicks can't undo each other.
		try {
			const res = await fetch('/api/admin/publishers/markets', {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ publisher: pub, market: m, on })
			});
			if (!res.ok) throw new Error();
			const body = await res.json();
			if (Array.isArray(body.markets)) pubMarkets = { ...pubMarkets, [pub]: data.markets.filter((x) => body.markets.includes(x)) };
		} catch {
			pubMarkets = { ...pubMarkets, [pub]: before };
			alert(`Could not save the ${m} licence for ${pub} — nothing was changed.`);
		}
	}

	// ── Add publisher ───────────────────────────────────────────────────────────
	let addOpen = $state(false);
	let newPublisher = $state('');
	async function addPublisher() {
		const name = newPublisher.trim();
		if (!name) return;
		const res = await fetch('/api/admin/publishers', {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
		});
		if (res.ok) { newPublisher = ''; addOpen = false; await invalidateAll(); } else alert('Could not add publisher');
	}
	async function deletePublisher(name) {
		if (!confirm(`Remove "${name}" from the publisher list? (its prefix & SKU mappings stay)`)) return;
		const res = await fetch(`/api/admin/publishers/${encodeURIComponent(name)}`, { method: 'DELETE' });
		if (res.ok) await invalidateAll();
	}

	// ── Prefix mapping ────────────────────────────────────────────────────────────
	async function setPrefix(prefix, publisher) {
		const res = await fetch('/api/admin/publisher-map', {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, publisher }),
		});
		if (!res.ok) { alert(`Could not update prefix ${prefix}`); return false; }
		await invalidateAll();
		return true;
	}

	// Edit-prefixes modal (for one publisher)
	let editName = $state(null);
	let newPrefix = $state('');
	const editPub = $derived(editName ? data.publishers.find((p) => p.name === editName) : null);
	let renameVal = $state('');
	let renameErr = $state('');
	let renaming = $state(false);
	function openEdit(name) { editName = name; newPrefix = ''; renameVal = name; renameErr = ''; }
	async function renamePub() {
		const to = renameVal.trim();
		if (!editName || !to || to === editName || renaming) return;
		if (!confirm(`Rename "${editName}" to "${to}"?\n\nUpdates prefixes, SKU mappings, series, webshop markets, shop page, sales figures and report rules.`)) return;
		renaming = true; renameErr = '';
		try {
			const res = await fetch(`/api/admin/publishers/${encodeURIComponent(editName)}`, {
				method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: to })
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok) { renameErr = body.message ?? `Rename failed (${res.status})`; return; }
			const old = editName;
			if (pubMarkets[old]) { const { [old]: m, ...rest } = pubMarkets; pubMarkets = { ...rest, [body.name]: m }; }
			await invalidateAll();
			editName = body.name;
		} finally { renaming = false; }
	}
	function closeEdit() { editName = null; }
	async function addPrefix() {
		const pfx = newPrefix.trim().toUpperCase();
		if (!pfx || !editName) return;
		if (await setPrefix(pfx, editName)) newPrefix = '';
	}

	// ── Unmapped prefixes modal ────────────────────────────────────────────────────
	let unmappedOpen = $state(false);
	/** @type {Record<string,string>} */
	let assignVals = $state({});
	async function assignUnmapped(prefix) {
		const name = (assignVals[prefix] ?? '').trim();
		if (!name) return;
		if (!data.allNames.includes(name)) {
			await fetch('/api/admin/publishers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
		}
		await setPrefix(prefix, name);
		assignVals = { ...assignVals, [prefix]: '' };
	}

	// ── Apply licences to products with an empty Publication ──────────────────
	let licOpen = $state(false);
	let licLoading = $state(false);
	let licApplying = $state(false);
	let licMsg = $state('');
	/** @type {{ groups: {publisher:string, licence:string[], products:{sku:string,name:string|null,sheetId:string|null,updatedBy:string|null,updatedAt:string|null}[]}[], total:number, unlicensed:number } | null} */
	let lic = $state(null);
	let licSel = $state(new Set());
	let licExpanded = $state(new Set());
	async function openLicences() {
		licOpen = true; licLoading = true; licMsg = ''; lic = null;
		try {
			const res = await fetch('/api/admin/publishers/apply-licences');
			if (!res.ok) throw new Error('failed');
			lic = await res.json();
			licSel = new Set(); // nothing pre-ticked: an empty Publication can also be a deliberate "not in the webshop"
			licExpanded = new Set();
		} catch { licMsg = 'Could not load — try again'; } finally { licLoading = false; }
	}
	const groupState = (g) => {
		const n = g.products.filter((p) => licSel.has(p.sku)).length;
		return n === 0 ? 'none' : n === g.products.length ? 'all' : 'some';
	};
	function toggleGroup(g) {
		const next = new Set(licSel);
		if (groupState(g) === 'all') g.products.forEach((p) => next.delete(p.sku)); else g.products.forEach((p) => next.add(p.sku));
		licSel = next;
	}
	function toggleSku(sku) { const next = new Set(licSel); if (next.has(sku)) next.delete(sku); else next.add(sku); licSel = next; }
	function toggleExpand(pub) { const next = new Set(licExpanded); if (next.has(pub)) next.delete(pub); else next.add(pub); licExpanded = next; }
	async function applyLicences() {
		if (!licSel.size) return;
		licApplying = true; licMsg = '';
		try {
			const res = await fetch('/api/admin/publishers/apply-licences', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skus: [...licSel] }) });
			if (!res.ok) throw new Error('failed');
			const r = await res.json();
			licOpen = false;
			resolvedMsg = `${r.updated} product${r.updated === 1 ? '' : 's'} now follow their publisher's licence ✓`;
		} catch { licMsg = 'Failed — try again'; } finally { licApplying = false; }
	}

	async function resolveAll() {
		if (!confirm('Re-apply all mappings to every line item? (~3s)')) return;
		resolving = true; resolvedMsg = '';
		try {
			const res = await fetch('/api/admin/publisher-map', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'resolve' }) });
			if (!res.ok) throw new Error('failed');
			resolvedMsg = 'Applied to all line items ✓';
		} catch { resolvedMsg = 'Failed — try again'; } finally { resolving = false; }
	}
</script>

<svelte:head><title>Publishers — Admin</title></svelte:head>
<svelte:window onkeydown={(e) => { if (e.key === 'Escape') { closeEdit(); addOpen = false; unmappedOpen = false; licOpen = false; } }} />

<AppNav active="publishers" user={data.user} />

<main class="page">
	<div class="page-header">
		<div>
			<h1 class="page-title">Publishers</h1>
			<p class="page-sub">All publishers and the SKU prefixes mapped to them. <strong>{data.unmapped.length}</strong> prefix{data.unmapped.length === 1 ? '' : 'es'} still unmapped.</p>
		</div>
		<div class="head-btns">
			<button class="btn-ghost" onclick={openLicences} title="Products with no webshop markets whose publisher now has a licence">Apply licences…</button>
			<button class="btn-ghost" onclick={resolveAll} disabled={resolving}>{resolving ? 'Applying…' : 'Apply to line items'}</button>
			<button class="btn-primary" onclick={() => (addOpen = true)}>+ Add publisher</button>
		</div>
	</div>
	{#if resolvedMsg}<p class="resolved">{resolvedMsg}</p>{/if}

	<div class="toolbar">
		<input class="search" placeholder="Search publisher or prefix…" bind:value={search} />
		<button class="btn-chip" class:warn={data.unmapped.length > 0} onclick={() => (unmappedOpen = true)}>
			Unmapped prefixes <span class="count">{data.unmapped.length}</span>
		</button>
	</div>

	<div class="card">
		<table>
			<thead>
				<tr><th>Publisher</th><th>Prefixes</th><th>Webshop markets</th><th class="num nowrap">Mapped SKUs</th><th></th></tr>
			</thead>
			<tbody>
				{#each filtered as p (p.name)}
					<tr class="pub-row">
						<td class="pub"><a href="/admin/publishers/{encodeURIComponent(p.name)}">{p.name}</a></td>
						<td>
							<div class="prefixes">
								{#if p.prefixes.length}
									{@const shown = expanded[p.name] ? p.prefixes : p.prefixes.slice(0, 1)}
									{#each shown as x}<span class="pfx-chip">{x.prefix}</span>{/each}
									{#if p.prefixes.length > 1}
										<button type="button" class="pfx-more" onclick={() => (expanded = { ...expanded, [p.name]: !expanded[p.name] })}
											title={expanded[p.name] ? 'Show fewer' : p.prefixes.slice(1).map((x) => x.prefix).join(', ')}>
											{expanded[p.name] ? 'Less' : `+${p.prefixes.length - 1}`}
										</button>
									{/if}
								{:else}
									<span class="none">— no prefix</span>
								{/if}
							</div>
						</td>
						<td class="markets">
							<div class="mkt-chips">
								{#each data.markets as m}
									<button type="button" class="mkt-chip" class:on={(pubMarkets[p.name] ?? []).includes(m)} onclick={() => toggleMarket(p.name, m)} title="Toggle {m} licence">{m}</button>
								{/each}
							</div>
						</td>
						<td class="num">{p.mapped_count || '—'}</td>
						<td class="actions">
							<div class="row-actions">
								<button class="btn-sm" onclick={() => openEdit(p.name)}>Edit</button>
								<a class="btn-sm" href="/admin/publishers/{encodeURIComponent(p.name)}">Map SKUs</a>
								<a class="btn-sm shop-btn" class:live={p.in_shop} href="/admin/publishers/{encodeURIComponent(p.name)}/shop-page"
									title={p.in_shop ? 'Shown in the shop' : 'Not shown in the shop'}><span class="shop-dot"></span>Shop page</a>
								<button class="btn-del icon" onclick={() => deletePublisher(p.name)} title="Remove publisher" aria-label="Remove {p.name}">
									<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
								</button>
							</div>
						</td>
					</tr>
				{/each}
				{#if filtered.length === 0}<tr><td colspan="5" class="empty">No publishers.</td></tr>{/if}
			</tbody>
		</table>
	</div>
</main>

<!-- Add publisher modal -->
{#if addOpen}
	<div class="overlay" onclick={() => (addOpen = false)} role="presentation">
		<div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
			<h3 class="modal-title">Add publisher</h3>
			<input class="in" placeholder="Publisher name (e.g. Magilano)" bind:value={newPublisher} onkeydown={(e) => e.key === 'Enter' && addPublisher()} />
			<div class="modal-foot"><button class="btn-ghost" onclick={() => (addOpen = false)}>Cancel</button><button class="btn-primary" onclick={addPublisher} disabled={!newPublisher.trim()}>Add</button></div>
		</div>
	</div>
{/if}

<!-- Edit prefixes modal -->
{#if editPub}
	<div class="overlay" onclick={closeEdit} role="presentation">
		<div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
			<h3 class="modal-title">Edit <span class="pub-name">{editPub.name}</span></h3>
			<p class="sub-head">Name</p>
			<div class="add-row">
				<input class="in" bind:value={renameVal} onkeydown={(e) => e.key === 'Enter' && renamePub()} aria-label="Publisher name" />
				<button class="btn-primary" onclick={renamePub} disabled={renaming || !renameVal.trim() || renameVal.trim() === editPub.name}>{renaming ? 'Renaming…' : 'Rename'}</button>
			</div>
			{#if renameErr}<p class="rename-err">{renameErr}</p>{/if}
			<p class="sub-head">Prefixes</p>
			<p class="modal-sub">SKU prefixes that count as this publisher under the SKU-publisher view.</p>
			<div class="chips">
				{#each editPub.prefixes as x (x.prefix)}
					<span class="pfx-chip big">{x.prefix}<button class="chip-x" onclick={() => setPrefix(x.prefix, '')} title="Unmap">✕</button></span>
				{:else}
					<span class="none">No prefixes yet.</span>
				{/each}
			</div>
			<div class="add-row">
				<input class="in" placeholder="Add prefix (e.g. IEL)" bind:value={newPrefix} onkeydown={(e) => e.key === 'Enter' && addPrefix()} />
				<button class="btn-primary" onclick={addPrefix} disabled={!newPrefix.trim()}>Add</button>
			</div>
			<p class="hint">Adding a prefix already used elsewhere moves it to {editPub.name}.</p>
			<div class="modal-foot"><button class="btn-ghost" onclick={closeEdit}>Done</button></div>
		</div>
	</div>
{/if}

<!-- Apply licences modal -->
{#if licOpen}
	<div class="overlay" onclick={() => (licOpen = false)} role="presentation">
		<div class="modal wide" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
			<h3 class="modal-title">Apply licences to unpublished products</h3>
			<p class="modal-sub">Products with <strong>no webshop markets</strong> whose publisher now has a licence. Applying makes them follow the publisher's licence (same markets ticked, and later licence changes follow automatically). Products with one or more markets chosen by hand, or with "override licence", are never listed. <strong>A product someone deliberately unpublished everywhere looks the same as one the import left empty</strong> — check "last changed" and tick only what should go live.</p>
			{#if licLoading}
				<p class="empty">Loading…</p>
			{:else if lic}
				{#if lic.groups.length === 0}
					<p class="empty">Nothing to apply — every product with an empty Publication belongs to a publisher without a licence.</p>
				{:else}
					<div class="lic-list">
						{#each lic.groups as g (g.publisher)}
							{@const st = groupState(g)}
							<div class="lic-group">
								<div class="lic-head">
									<input type="checkbox" checked={st === 'all'} indeterminate={st === 'some'} onchange={() => toggleGroup(g)} aria-label="Select {g.publisher}" />
									<button type="button" class="lic-name" onclick={() => toggleExpand(g.publisher)}>
										<span class="caret" class:open={licExpanded.has(g.publisher)}>▸</span>{g.publisher}
									</button>
									<span class="lic-count">{g.products.filter((p) => licSel.has(p.sku)).length}/{g.products.length}</span>
									<span class="lic-mkts">{#each g.licence as m}<span class="mkt-chip on static">{m}</span>{/each}</span>
								</div>
								{#if licExpanded.has(g.publisher)}
									<div class="lic-products">
										{#each g.products as p (p.sku)}
											<label class="lic-prod">
												<input type="checkbox" checked={licSel.has(p.sku)} onchange={() => toggleSku(p.sku)} />
												<span class="lic-sku">{p.sku}</span>
												{#if p.sheetId}<a href="/sheet/{p.sheetId}" target="_blank" rel="noopener" onclick={(e) => e.stopPropagation()}>{p.name ?? 'Open sheet'}</a>{:else}<span class="none">{p.name ?? 'no sheet'}</span>{/if}
												<span class="lic-changed">{#if p.updatedAt}last changed {new Date(p.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}{#if p.updatedBy}{' '}by {p.updatedBy.split('@')[0]}{/if}{/if}</span>
											</label>
										{/each}
									</div>
								{/if}
							</div>
						{/each}
					</div>
					{#if lic.unlicensed}<p class="hint">{lic.unlicensed} other product{lic.unlicensed === 1 ? '' : 's'} with an empty Publication belong to publishers without a licence — they're left as is.</p>{/if}
				{/if}
			{/if}
			{#if licMsg}<p class="lic-err">{licMsg}</p>{/if}
			<div class="modal-foot">
				<button class="btn-ghost" onclick={() => (licOpen = false)}>Cancel</button>
				{#if lic?.groups.length}<button class="btn-primary" onclick={applyLicences} disabled={licApplying || !licSel.size}>{licApplying ? 'Applying…' : `Apply to ${licSel.size} product${licSel.size === 1 ? '' : 's'}`}</button>{/if}
			</div>
		</div>
	</div>
{/if}

<!-- Unmapped prefixes modal -->
{#if unmappedOpen}
	<div class="overlay" onclick={() => (unmappedOpen = false)} role="presentation">
		<div class="modal wide" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
			<h3 class="modal-title">Unmapped prefixes</h3>
			<p class="modal-sub">Prefixes seen in sales with no publisher. Assign each to a publisher (type a new name to create it).</p>
			{#if data.unmapped.length === 0}
				<p class="empty">All prefixes are mapped 🎉</p>
			{:else}
				<datalist id="pub-names">{#each data.allNames as n}<option value={n}></option>{/each}</datalist>
				<table class="um-table">
					<thead><tr><th>Prefix</th><th class="num">Sheets</th><th class="num">Lines</th><th class="num">Revenue</th><th>Publisher</th></tr></thead>
					<tbody>
						{#each data.unmapped as u (u.prefix)}
							<tr>
								<td class="pfx">{u.prefix}</td>
								<td class="num" class:zero={!u.sheets}>{numFmt.format(u.sheets)}</td>
								<td class="num">{numFmt.format(u.lines)}</td>
								<td class="num">{dkkFmt(u.dkk)}</td>
								<td class="assign">
									<input class="in sm" list="pub-names" placeholder="Publisher…" bind:value={assignVals[u.prefix]} onkeydown={(e) => e.key === 'Enter' && assignUnmapped(u.prefix)} />
									<button class="btn-sm" onclick={() => assignUnmapped(u.prefix)} disabled={!(assignVals[u.prefix] ?? '').trim()}>Assign</button>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{/if}
			<div class="modal-foot"><button class="btn-ghost" onclick={() => (unmappedOpen = false)}>Done</button></div>
		</div>
	</div>
{/if}

<style>
	.page { max-width: 1200px; margin: 0 auto; padding: 40px 28px 80px; }
	.page-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
	.page-title { font-size: 26px; font-weight: 800; color: #18181B; letter-spacing: -0.5px; margin: 0 0 4px; }
	.page-sub { font-size: 14px; color: #A89060; font-weight: 500; margin: 0; }
	.page-sub strong { color: #7B3803; }
	.head-btns { display: flex; gap: 8px; }
	.resolved { font-size: 13px; font-weight: 700; color: #15803D; margin: 0 0 12px; }

	.toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; }
	.search { flex: 1; max-width: 340px; padding: 9px 14px; border: 1px solid var(--border); border-radius: 9px; font-size: 14px; font-family: inherit; outline: none; background: #FFFBF0; }
	.search:focus { border-color: #F57832; box-shadow: 0 0 0 3px rgba(245,120,50,0.12); background: #fff; }
	.btn-chip { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border: 1px solid var(--border); border-radius: 100px; background: #fff; font-size: 13px; font-weight: 700; font-family: inherit; cursor: pointer; }
	.btn-chip.warn { border-color: #FDE68A; background: #FEF9C3; color: #92400E; }
	.btn-chip .count { background: #F57832; color: #fff; border-radius: 100px; padding: 1px 8px; font-size: 12px; }
	.btn-chip.warn .count { background: #D97706; }

	.card { background: #fff; border: 1px solid var(--border); border-radius: 14px; overflow: hidden; }
	table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
	thead th { text-align: left; background: #FBEFCB; color: #7B3803; font-weight: 800; padding: 11px 18px; border-bottom: 1px solid var(--border); }
	th.num, td.num { text-align: right; }
	tbody td { padding: 10px 18px; border-bottom: 1px solid #F5EDD8; color: #3f3a33; vertical-align: middle; }
	tbody tr:last-child td { border-bottom: none; }
	tr.pub-row { transition: background 0.1s; }
	tr.pub-row:hover { background: #F4F4F5; }
	td.pub a { font-weight: 800; color: #7B3803; text-decoration: none; }
	td.pub a:hover { text-decoration: underline; }
	.prefixes { display: flex; flex-wrap: wrap; gap: 4px; }
	.pfx-more { font-size: 11px; font-weight: 800; color: #7B3803; background: #FFF3E2; border: 1px solid #F5D9B8; border-radius: 6px; padding: 1px 7px; cursor: pointer; font-family: inherit; }
	.pfx-more:hover { background: #FDE6C8; }
	th.nowrap { white-space: nowrap; }
	.pfx-chip { font-size: 11px; font-weight: 800; color: #18181B; background: #F4F4F5; border-radius: 6px; padding: 2px 7px; font-variant-numeric: tabular-nums; }
	.mkt-chips { display: flex; flex-wrap: nowrap; gap: 4px; }
	td.markets { white-space: nowrap; }
	.mkt-chip { font-size: 11px; font-weight: 800; letter-spacing: 0.3px; color: #A1A1AA; background: #fff; border: 1px solid var(--border, #E4E4E7); border-radius: 6px; padding: 3px 8px; cursor: pointer; font-family: inherit; transition: all 0.12s; }
	.mkt-chip:hover { border-color: #F57832; color: #F57832; }
	.mkt-chip.on { color: #fff; background: #F57832; border-color: #F57832; }
	.none { color: #C4B998; font-size: 12px; font-style: italic; }
	.actions { text-align: right; }
	.row-actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: nowrap; }
	td.actions { white-space: nowrap; width: 1%; }
	.empty { text-align: center; color: #A1A1AA; padding: 20px; }

	.btn-primary { padding: 9px 16px; background: #F57832; color: #fff; border: none; border-radius: 9px; font-size: 14px; font-weight: 700; font-family: inherit; cursor: pointer; white-space: nowrap; }
	.btn-primary:disabled { opacity: 0.55; cursor: default; }
	.btn-ghost { padding: 9px 16px; background: #fff; border: 1px solid var(--border); border-radius: 9px; font-size: 14px; font-weight: 600; font-family: inherit; cursor: pointer; white-space: nowrap; }
	.btn-sm { padding: 5px 11px; background: #fff; border: 1px solid var(--border); border-radius: 8px; font-size: 12px; font-weight: 700; font-family: inherit; cursor: pointer; text-decoration: none; color: #18181B; white-space: nowrap; }
	.btn-sm:hover { background: #FAFAFA; }
	.shop-btn { display: inline-flex; align-items: center; gap: 6px; color: #71717A; }
	.shop-dot { width: 7px; height: 7px; border-radius: 50%; background: #D4D4D8; flex: none; }
	.shop-btn.live { background: #E9F7EC; border-color: #86D19A; color: #166534; }
	.shop-btn.live:hover { background: #DCF2E1; }
	.shop-btn.live .shop-dot { background: #16a34a; }
	.btn-del { padding: 5px 11px; border: 1px solid #fecaca; color: #dc2626; background: none; border-radius: 8px; font-size: 12px; font-weight: 600; cursor: pointer; font-family: inherit; }
	.btn-del:hover { background: #FEF2F2; }
	.btn-del.icon { display: inline-flex; align-items: center; justify-content: center; padding: 6px; }

	.overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; padding: 20px; z-index: 50; }
	.modal { background: #fff; border-radius: 16px; padding: 24px; max-width: 460px; width: 100%; box-shadow: 0 20px 60px rgba(0,0,0,0.25); }
	.modal.wide { max-width: 640px; max-height: 85vh; overflow-y: auto; }
	.modal-title { font-size: 18px; font-weight: 800; margin: 0 0 4px; }
	.sub-head { font-size: 12px; font-weight: 800; color: #52525B; text-transform: uppercase; letter-spacing: 0.3px; margin: 16px 0 6px; }
	.rename-err { font-size: 13px; color: #dc2626; margin: 6px 0 0; }
	.pub-name, .pub { color: #7B3803; }
	.modal-sub { font-size: 13px; color: #A1A1AA; margin: 0 0 16px; }
	.in { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid var(--border); border-radius: 9px; font-size: 14px; font-family: inherit; outline: none; }
	.in:focus { border-color: #F57832; box-shadow: 0 0 0 3px rgba(245,120,50,0.12); }
	.in.sm { padding: 6px 10px; font-size: 13px; }
	.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }
	.pfx-chip.big { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; padding: 4px 8px; }
	.chip-x { border: none; background: none; color: #A1A1AA; cursor: pointer; font-size: 12px; padding: 0; }
	.chip-x:hover { color: #dc2626; }
	.add-row { display: flex; gap: 8px; }
	.hint { font-size: 12px; color: #A1A1AA; margin: 10px 0 0; }
	.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
	.um-table { width: 100%; border-collapse: collapse; font-size: 13px; }
	.um-table th { text-align: left; color: #A1A1AA; font-size: 11px; text-transform: uppercase; letter-spacing: 0.3px; padding: 6px 8px; border-bottom: 1px solid var(--border); }
	.um-table td { padding: 7px 8px; border-bottom: 1px solid #F5EDD8; }
	.um-table td.pfx { font-weight: 800; }
	.um-table td.zero { color: #A1A1AA; }
	.assign { display: flex; gap: 6px; }
	.lic-list { border: 1px solid var(--border); border-radius: 10px; max-height: 50vh; overflow-y: auto; }
	.lic-group { border-bottom: 1px solid #F5EDD8; }
	.lic-group:last-child { border-bottom: none; }
	.lic-head { display: flex; align-items: center; gap: 10px; padding: 8px 12px; }
	.lic-name { flex: 1; text-align: left; background: none; border: none; font-family: inherit; font-size: 13.5px; font-weight: 800; color: #7B3803; cursor: pointer; padding: 0; display: flex; align-items: center; gap: 6px; }
	.caret { display: inline-block; transition: transform .12s; color: #A89060; font-size: 11px; }
	.caret.open { transform: rotate(90deg); }
	.lic-count { font-size: 12px; font-weight: 700; color: #A89060; font-variant-numeric: tabular-nums; }
	.lic-mkts { display: flex; gap: 3px; }
	.mkt-chip.static { cursor: default; padding: 2px 6px; font-size: 10px; }
	.lic-products { padding: 2px 12px 10px 36px; display: flex; flex-direction: column; gap: 4px; }
	.lic-prod { display: flex; align-items: center; gap: 8px; font-size: 12.5px; cursor: pointer; }
	.lic-sku { font-weight: 800; min-width: 90px; font-variant-numeric: tabular-nums; }
	.lic-changed { margin-left: auto; font-size: 11px; color: #A1A1AA; white-space: nowrap; }
	.lic-prod a { color: #3f3a33; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.lic-prod a:hover { text-decoration: underline; }
	.lic-err { color: #dc2626; font-size: 13px; font-weight: 700; margin: 10px 0 0; }
	.assign .in { max-width: 180px; }
</style>

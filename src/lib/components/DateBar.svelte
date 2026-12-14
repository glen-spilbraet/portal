<script>
	import { goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';

	// Shared sticky date picker for Stats + Product. Navigates within the current
	// route (period/from/to) and writes a `statsRange` cookie so the selection
	// mirrors when switching between the two views. `filters` (optional) is
	// preserved in the URL on date changes.
	let { selected, range, yearOptions, quarterOptions, monthOptions, filters = {}, syncMeta = null } = $props();

	// ── Data freshness chip ───────────────────────────────────────────────────
	// Derived purely from sales_sync_meta: green when the last run is recent,
	// amber when it's gone stale (> ~28h, i.e. a daily run was missed), red on a
	// sync error. Absent syncMeta → no chip (e.g. public share page).
	const STALE_MS = 28 * 3600 * 1000;
	function relTime(iso) {
		const t = Date.parse(iso);
		if (!Number.isFinite(t)) return 'unknown';
		const mins = Math.round((Date.now() - t) / 60000);
		if (mins < 1) return 'just now';
		if (mins < 60) return `${mins} min ago`;
		const hrs = Math.round(mins / 60);
		if (hrs < 24) return `${hrs} h ago`;
		const days = Math.round(hrs / 24);
		return days === 1 ? 'yesterday' : `${days} days ago`;
	}
	const fresh = $derived.by(() => {
		if (!syncMeta) return null;
		const { last_run, status, deal_count } = syncMeta;
		const ageMs = last_run ? Date.now() - Date.parse(last_run) : Infinity;
		const absolute = last_run ? new Date(last_run).toLocaleString('da-DK') : 'never';
		const count = deal_count != null ? ` · ${deal_count} deals` : '';
		if (status === 'error') return { cls: 'bad', label: 'Sync error', title: `Last sync FAILED — data may be stale.\nLast completed: ${absolute}${count}` };
		// While running, last_run is the start time; no run takes 15 minutes.
		if (status === 'running' && ageMs > 15 * 60 * 1000) return { cls: 'bad', label: 'Sync interrupted', title: `The last sync did not finish.\nStarted: ${absolute}${count}` };
		if (status === 'running') return { cls: 'run', label: 'Syncing…', title: `A sync is running.\nLast completed: ${absolute}${count}` };
		if (!last_run || ageMs > STALE_MS) return { cls: 'warn', label: `Stale · ${relTime(last_run)}`, title: `Data may be stale (no recent sync).\nLast run: ${absolute}${count}` };
		return { cls: 'ok', label: `Updated ${relTime(last_run)}`, title: `Sales data as of ${absolute}${count}` };
	});

	// ── Admin: sync now ───────────────────────────────────────────────────────
	// Runs the nightly sync's steps one request at a time, then reloads the
	// page data (caches are keyed on the sync time, so they refresh by themselves).
	const isAdmin = $derived(page.data?.user?.role === 'admin');
	const SYNC_STEPS = [['deals', 'Deals'], ['changes', 'Changes'], ['forecast', 'Forecast'], ['lines', 'Line items']];
	let syncing = $state(false);
	let syncStep = $state(0);
	let syncError = $state('');
	async function syncNow() {
		if (syncing) return;
		syncing = true;
		syncError = '';
		/** @type {string | null} */
		let since = null;
		try {
			for (let i = 0; i < SYNC_STEPS.length; i++) {
				syncStep = i;
				const [step, label] = SYNC_STEPS[i];
				const res = await fetch('/api/admin/sales-sync', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ step, since }),
				});
				const body = await res.json().catch(() => ({}));
				if (!res.ok) throw new Error(body.message || `${label} failed (${res.status})`);
				if (step === 'deals') since = body.since ?? null;
			}
			await invalidateAll();
		} catch (e) {
			syncError = e instanceof Error ? e.message : String(e);
		} finally {
			syncing = false;
		}
	}

	let scrollY = $state(0);
	const isQuickSelected = $derived(selected !== 'custom');
	// Disable the picker only while a date change WE triggered is loading. Prevents
	// the race where a user picks a quick option (which auto-navigates) and then
	// clicks Apply mid-load, overriding the pick with the stale custom-range inputs.
	// Scoped to bar-initiated navigations so it doesn't flash on menu route changes.
	let busy = $state(false);

	function addFilters(p) {
		if (filters.levels?.length) p.set('level', filters.levels.join(','));
		if (filters.groups?.length) p.set('group', filters.groups.join(','));
		if (filters.countries?.length) p.set('country', filters.countries.join(','));
		if (filters.rep) p.set('rep', filters.rep);
		return p;
	}
	function setCookie(datePart) {
		document.cookie = `statsRange=${encodeURIComponent(datePart)}; path=/; max-age=31536000; samesite=lax`;
	}
	async function pickQuick(e) {
		if (busy) return;
		const v = e.currentTarget.value;
		if (!v) return;
		setCookie(`period=${v}`);
		const p = new URLSearchParams();
		p.set('period', v);
		busy = true;
		try {
			await goto(`?${addFilters(p).toString()}`, { noScroll: true });
		} finally {
			busy = false;
		}
	}
	async function applyCustom(e) {
		e.preventDefault();
		if (busy) return;
		const f = e.currentTarget;
		if (!f.from.value || !f.to.value) return;
		setCookie(`from=${f.from.value}&to=${f.to.value}`);
		const p = new URLSearchParams();
		p.set('from', f.from.value);
		p.set('to', f.to.value);
		busy = true;
		try {
			await goto(`?${addFilters(p).toString()}`, { noScroll: true });
		} finally {
			busy = false;
		}
	}
</script>

<svelte:window bind:scrollY />

<div class="date-bar" class:scrolled={scrollY > 4}>
	<div class="date-bar-inner">
		{#if fresh}
		<div class="fresh-wrap">
			<div class="freshness {fresh.cls}" title={fresh.title}>
				<span class="dot"></span>{fresh.label}
			</div>
		{#if isAdmin}
			<button type="button" class="sync-btn" class:err={syncError} onclick={syncNow} disabled={syncing} title={syncError || 'Sync sales data from HubSpot now'}>
				{#if syncing}<span class="spinner dark" aria-hidden="true"></span>{SYNC_STEPS[syncStep][1]} {syncStep + 1}/{SYNC_STEPS.length}{:else if syncError}Sync failed · Retry{:else}Sync now{/if}
			</button>
		{/if}
		</div>
		{/if}
		<div class="range-controls" class:busy aria-busy={busy}>
			<select class="quick-select" class:active={isQuickSelected} aria-label="Quick select" onchange={pickQuick} disabled={busy}>
				<option value="" disabled selected={!isQuickSelected}>Quick Select</option>
				<optgroup label="Year">
					{#each yearOptions as o}<option value={o.key} selected={selected === o.key}>{o.label}</option>{/each}
				</optgroup>
				<optgroup label="Quarter">
					{#each quarterOptions as o}<option value={o.key} selected={selected === o.key}>{o.label}</option>{/each}
				</optgroup>
				<optgroup label="Month">
					{#each monthOptions as o}<option value={o.key} selected={selected === o.key}>{o.label}</option>{/each}
				</optgroup>
			</select>

			<form class="custom-range" onsubmit={applyCustom}>
				<input type="date" name="from" value={range.start} class="date-input" aria-label="From date" disabled={busy} />
				<span class="range-dash">–</span>
				<input type="date" name="to" value={range.endInclusive} class="date-input" aria-label="To date" disabled={busy} />
				<button type="submit" class="apply-btn" class:active={selected === 'custom'} disabled={busy}>
					{#if busy}<span class="spinner" aria-hidden="true"></span>Loading{:else}Apply{/if}
				</button>
			</form>
		</div>
	</div>
</div>

<style>
	.date-bar {
		position: sticky;
		top: 0;
		z-index: 30;
		background: #fff;
		border-bottom: 1px solid var(--border);
		transition: box-shadow 0.18s ease;
	}
	.date-bar.scrolled { box-shadow: 0 3px 14px rgba(0, 0, 0, 0.06); }
	.date-bar-inner {
		max-width: 1140px;
		margin: 0 auto;
		padding: 9px 28px;
		display: flex;
		align-items: center;
		justify-content: flex-end;
	}
	.range-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; transition: opacity 0.15s ease; }
	.range-controls.busy { opacity: 0.75; }

	/* Data freshness chip — floats left, controls stay right. */
	.freshness { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 100px; white-space: nowrap; cursor: default; }
	.freshness .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
	.freshness.ok   { background: #EAF7EF; color: #16794C; }
	.freshness.ok .dot   { background: #16794C; }
	.freshness.warn { background: #FDEBD2; color: #B4611A; }
	.freshness.warn .dot { background: #E0892B; }
	.freshness.bad  { background: #FDECEC; color: #C4381B; }
	.freshness.bad .dot  { background: #C4381B; }
	.freshness.run  { background: #F4F4F5; color: #52525B; }
	.freshness.run .dot  { background: #A1A1AA; }
	.fresh-wrap { margin-right: auto; display: inline-flex; align-items: center; }
	.sync-btn {
		margin-left: 8px; display: inline-flex; align-items: center; gap: 6px;
		font-family: inherit; font-size: 12px; font-weight: 700; color: #524431;
		background: #fff; border: 1px solid var(--border); border-radius: 100px; padding: 3px 11px; cursor: pointer; white-space: nowrap;
	}
	.sync-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
	.sync-btn:disabled { cursor: progress; color: #9A8C74; }
	.sync-btn.err { border-color: #F1B5A8; color: #C4381B; }
	.spinner.dark { border-color: rgba(82, 68, 49, 0.25); border-top-color: #524431; }
	@media (max-width: 640px) { .fresh-wrap { display: none; } }
	.range-controls.busy .quick-select,
	.range-controls.busy .date-input { cursor: progress; }
	.quick-select:disabled,
	.date-input:disabled { background: #F7F4EE; color: #9A8C74; cursor: progress; }
	.quick-select {
		font-family: inherit; font-size: 13px; font-weight: 700; color: #524431;
		background: #fff; border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px; cursor: pointer;
	}
	.quick-select:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px rgba(245, 120, 50, 0.15); }
	.quick-select.active { background: #FFE6A5; color: #7B3803; border-color: #F4CE7A; }
	.custom-range { display: flex; align-items: center; gap: 6px; }
	.date-input {
		font-family: inherit; font-size: 13px; font-weight: 600; color: #524431;
		background: #fff; border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px;
	}
	.date-input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px rgba(245, 120, 50, 0.15); }
	.range-dash { color: #A88B52; font-weight: 700; }
	.apply-btn {
		display: inline-flex; align-items: center; gap: 6px;
		font-family: inherit; font-size: 13px; font-weight: 700; color: #fff;
		background: var(--accent); border: none; border-radius: 8px; padding: 7px 14px; transition: background 0.15s;
	}
	.apply-btn:hover { background: var(--accent-hover); }
	.apply-btn.active { box-shadow: 0 0 0 3px rgba(245, 120, 50, 0.2); }
	.apply-btn:disabled { cursor: progress; opacity: 0.9; }
	.spinner {
		width: 12px; height: 12px; border-radius: 50%;
		border: 2px solid rgba(255, 255, 255, 0.45); border-top-color: #fff;
		animation: db-spin 0.6s linear infinite;
	}
	@keyframes db-spin { to { transform: rotate(360deg); } }
</style>

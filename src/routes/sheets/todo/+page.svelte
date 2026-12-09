<script>
	import { enhance } from '$app/forms';
	import AppNav from '$lib/components/AppNav.svelte';

	let { data, form } = $props();
	let creating = $state(false);

	const pct = (l) => (l.item_count ? Math.round((l.complete_count / l.item_count) * 100) : 0);
	const fmtDate = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
	const who = (e) => (e ? e.split('@')[0] : '');
</script>

<svelte:head><title>Todo Lists — Sheets</title></svelte:head>

<div class="page">
	<AppNav active="sheets" user={data.user} />

	<main>
		<div class="page-header">
			<div class="title-row">
				<a class="back" href="/sheets">← Sheets</a>
				<h1 class="page-title">Todo Lists</h1>
				<span class="total-badge">{data.lists.length}</span>
			</div>
			<form method="POST" action="?/create" class="new-form" use:enhance={() => { creating = true; return async ({ update }) => { await update(); creating = false; }; }}>
				<input name="name" placeholder="New list name…" maxlength="120" required autocomplete="off" />
				<button class="btn-primary" disabled={creating}>Create list</button>
			</form>
		</div>
		{#if form?.error}<p class="error">{form.error}</p>{/if}

		{#if data.lists.length === 0}
			<div class="empty">
				<p class="empty-title">No todo lists yet</p>
			</div>
		{:else}
			<div class="lists">
				{#each data.lists as l (l.id)}
					<a class="list-card" href="/sheets/todo/{l.id}">
						<div class="lc-main">
							<h2>{l.name}</h2>
							<p class="meta">{l.item_count} product{l.item_count === 1 ? '' : 's'}{#if l.created_by} · {who(l.created_by)}{/if} · {fmtDate(l.updated_at)}</p>
						</div>
						<div class="lc-progress" title="{l.complete_count} of {l.item_count} complete">
							<span class="bar"><span class="fill" class:full={l.item_count && l.complete_count === l.item_count} style="width:{pct(l)}%"></span></span>
							<span class="pct">{l.complete_count}/{l.item_count}</span>
						</div>
					</a>
				{/each}
			</div>
		{/if}
	</main>
</div>

<style>
	.page { min-height: 100vh; display: flex; flex-direction: column; }
	main { flex: 1; max-width: 960px; margin: 0 auto; width: 100%; padding: 32px 28px 80px; }

	.page-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; }
	.title-row { display: flex; align-items: center; gap: 12px; }
	.back { font-size: 13px; color: #6D5BD0; text-decoration: none; font-weight: 600; }
	.back:hover { text-decoration: underline; }
	.page-title { font-size: 18px; font-weight: 700; color: #18181B; letter-spacing: -0.3px; }
	.total-badge { font-size: 12px; font-weight: 600; color: #71717A; background: #f4f4f5; border-radius: 100px; padding: 2px 10px; }

	.new-form { display: flex; gap: 8px; }
	.new-form input { width: 240px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 100px; font: inherit; font-size: 13px; background: #fff; }
	.btn-primary { padding: 8px 16px; border-radius: 100px; border: none; background: var(--accent); color: #fff; font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; }
	.btn-primary:hover { background: var(--accent-hover); }
	.btn-primary:disabled { opacity: 0.6; cursor: default; }
	.error { color: var(--danger); font-size: 13px; margin: -8px 0 16px; }

	.empty { text-align: center; padding: 90px 24px; }
	.empty-title { font-size: 15px; font-weight: 700; color: #71717A; }

	.lists { display: flex; flex-direction: column; gap: 10px; }
	.list-card {
		display: flex; align-items: center; gap: 20px; padding: 14px 20px;
		background: #fff; border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow);
		text-decoration: none; color: inherit; transition: box-shadow 0.2s;
	}
	.list-card:hover { box-shadow: var(--shadow-lg); }
	.lc-main { flex: 1; min-width: 0; }
	h2 { font-size: 15px; font-weight: 700; color: #18181B; }
	.meta { font-size: 12px; color: #A1A1AA; margin-top: 2px; }
	.lc-progress { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
	.bar { width: 140px; height: 8px; border-radius: 100px; background: #f4f4f5; overflow: hidden; }
	.fill { display: block; height: 100%; background: var(--accent); border-radius: 100px; }
	.fill.full { background: #16a34a; }
	.pct { font-size: 12px; font-weight: 700; color: #52525B; min-width: 52px; text-align: right; font-variant-numeric: tabular-nums; }
</style>

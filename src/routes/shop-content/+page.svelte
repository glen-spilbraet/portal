<script>
	import { LANGS, langShort } from '$lib/languages.js';
	import AppNav from '$lib/components/AppNav.svelte';

	let { data } = $props();

	let query = $state('');
	/** @type {'all' | 'shown' | 'hidden'} */
	let filter = $state('all');

	const shownCount = $derived(data.publishers.filter((/** @type {any} */ p) => p.show).length);
	const filtered = $derived.by(() => {
		const q = query.trim().toLowerCase();
		return data.publishers.filter((/** @type {any} */ p) =>
			(filter === 'all' || (filter === 'shown') === p.show) && (!q || p.name.toLowerCase().includes(q)));
	});
</script>

<svelte:head><title>Shop Content</title></svelte:head>

<AppNav active="shop-content" user={data.user} />

<main class="page">
	<div class="page-header">
		<h1 class="page-title">Shop Content</h1>
		<div class="tools">
			<div class="seg">
				<button type="button" class:on={filter === 'all'} onclick={() => (filter = 'all')}>All <span>{data.publishers.length}</span></button>
				<button type="button" class:on={filter === 'shown'} onclick={() => (filter = 'shown')}>In shop <span>{shownCount}</span></button>
				<button type="button" class:on={filter === 'hidden'} onclick={() => (filter = 'hidden')}>Hidden <span>{data.publishers.length - shownCount}</span></button>
			</div>
			<input class="search" type="search" placeholder="Search publishers" bind:value={query} />
		</div>
	</div>

	<div class="card">
		{#each filtered as p (p.name)}
			<a class="row" href="/shop-content/{encodeURIComponent(p.name)}">
				<span class="name">{p.name}</span>
				<span class="series">{#if p.series}{p.series_shown}/{p.series} series in shop{/if}</span>
				<span class="status">
					<span class="pill" class:shop={p.show}>{p.show ? 'In shop' : 'Hidden'}</span>
					<span class="pill" class:ok={p.image}>{p.image ? 'Image' : 'No image'}</span>
					{#each LANGS as l (l)}<span class="lang" class:ok={p.langs.includes(l)}>{langShort(l)}</span>{/each}
				</span>
			</a>
		{:else}
			<p class="empty">No publishers.</p>
		{/each}
	</div>
</main>

<style>
	.page { max-width: 900px; margin: 0 auto; padding: 32px 28px 80px; }
	@media (max-width: 640px) { .page { padding: 24px 16px 60px; } }
	.page-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; }
	.page-title { font-size: 24px; font-weight: 800; color: #18181B; letter-spacing: -0.5px; margin: 0; }
	.tools { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
	.search { width: 220px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 100px; font: inherit; font-size: 13px; background: #fff; }
	.seg { display: inline-flex; border: 1px solid var(--border); border-radius: 100px; overflow: hidden; background: #fff; }
	.seg button { padding: 7px 13px; border: none; background: none; font: inherit; font-size: 13px; font-weight: 600; color: #71717A; cursor: pointer; }
	.seg button span { font-weight: 500; color: #A1A1AA; margin-left: 3px; }
	.seg button.on { background: #FFE6A5; color: #7B3803; }
	.seg button.on span { color: #7B3803; }

	.card { background: #fff; border: 1px solid var(--border); border-radius: 14px; overflow: hidden; }
	.row { display: flex; align-items: center; gap: 10px; padding: 11px 14px; border-bottom: 1px solid #F5EDD8; text-decoration: none; color: inherit; flex-wrap: wrap; }
	.row:last-child { border-bottom: none; }
	.row:hover { background: #FFF8EC; }
	.name { font-weight: 700; color: #18181B; }
	.series { font-size: 12px; color: #A1A1AA; margin-right: auto; }
	.status { display: inline-flex; gap: 4px; align-items: center; }
	.pill { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 100px; background: #F4F4F5; color: #A1A1AA; }
	.pill.ok { background: #E9F7EC; color: #16a34a; }
	.pill.shop { background: #16a34a; color: #fff; }
	.lang { font-size: 10px; font-weight: 700; padding: 2px 5px; border-radius: 5px; background: #F4F4F5; color: #C4C4CC; }
	.lang.ok { background: #E9F7EC; color: #16a34a; }
	.empty { color: #A1A1AA; padding: 24px 14px; margin: 0; text-align: center; }
</style>

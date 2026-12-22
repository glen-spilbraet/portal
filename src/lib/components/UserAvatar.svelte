<script>
	/**
	 * A user's round profile photo, or their initial when they have none
	 * (or the photo fails to load). `empty` draws a placeholder for "nobody".
	 * @type {{ photo?: string | null, name?: string | null, size?: number, empty?: boolean }}
	 */
	let { photo = null, name = '', size = 24, empty = false } = $props();

	let failed = $state('');
	const src = $derived(!empty && photo && failed !== photo ? photo : null);
	const initial = $derived((name ?? '').trim()[0]?.toUpperCase() ?? '?');
</script>

<span class="ua" class:empty style="width:{size}px;height:{size}px;font-size:{Math.round(size * 0.46)}px;" title={empty ? undefined : name || undefined}>
	{#if src}
		<img {src} alt="" loading="lazy" onerror={() => (failed = photo ?? '')} />
	{:else if !empty}
		{initial}
	{/if}
</span>

<style>
	.ua {
		display: inline-flex; align-items: center; justify-content: center;
		flex-shrink: 0; overflow: hidden;
		border-radius: 50%;
		background: #FFE6A5; color: #7B3803;
		font-weight: 800; line-height: 1;
		user-select: none;
	}
	.ua.empty { background: transparent; border: 1px dashed #D4D4D8; }
	img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>

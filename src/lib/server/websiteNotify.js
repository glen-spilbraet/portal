/**
 * Tell the public website (spilbraet.dk / bradspel.se / brettspill.no) that something it shows
 * changed, so it drops its cached copies at once instead of after its timer (website repo:
 * src/routes/api/portal-webhook, cacheVersion.js). Called from hooks.server.js after a
 * successful change to events (see WEBSITE_EVENT_ROUTES there).
 *
 * Where: WEBSITE_WEBHOOK_URLS (comma-separated, wrangler.toml vars). Both website environments
 * read the production Portal, so production notifies both; the dev Portal feeds no website.
 * Auth: Bearer WEBSITE_FEED_KEY (the website keeps the same key as PORTAL_FEED_KEY).
 */

/** @param {any} env */
const websiteWebhooks = (env) =>
	String(env?.WEBSITE_WEBHOOK_URLS ?? '').split(',').map((u) => u.trim()).filter((u) => /^https:\/\//.test(u));

/**
 * @param {any} platform SvelteKit platform (env, context.waitUntil)
 * @param {{ type: 'events' }} change
 */
export async function notifyWebsite(platform, change) {
	const key = platform?.env?.WEBSITE_FEED_KEY;
	const urls = websiteWebhooks(platform?.env);
	if (!key || !urls.length) return;
	const send = Promise.allSettled(urls.map(async (url) => {
		const res = await fetch(url, {
			method: 'POST',
			headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': 'spilbraet-portal/1.0' },
			body: JSON.stringify(change),
			signal: AbortSignal.timeout(8000)
		});
		if (!res.ok) console.warn(`website notify ${url}: ${res.status}`);
	}));
	// Don't hold up the save; finish in the background when the runtime allows it.
	if (platform?.context?.waitUntil) platform.context.waitUntil(send);
	else await send;
}

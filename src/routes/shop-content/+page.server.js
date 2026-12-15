import { error } from '@sveltejs/kit';

/** Sales → Shop Content: every publisher with the state of its webshop landing page. */
export async function load({ parent, platform }) {
	const { user } = await parent();
	if (!user?.permissions?.shop_content) error(403, "You don't have access to this section.");
	const db = platform?.env?.SALES_DB;
	if (!db) error(500, 'Database unavailable');

	const [pubs, pages, texts, series] = await db.batch([
		db.prepare('SELECT name FROM publisher ORDER BY name COLLATE NOCASE'),
		db.prepare("SELECT ref, image_key, show_in_shop FROM brand_page WHERE kind = 'publisher'"),
		db.prepare(`SELECT ref, language FROM brand_page_text WHERE kind = 'publisher'
			AND (trim(COALESCE(subheader,'')) != '' OR trim(COALESCE(body,'')) != '')`),
		db.prepare(`SELECT s.publisher, COUNT(*) AS n, COALESCE(SUM(b.show_in_shop), 0) AS shown
			FROM series s LEFT JOIN brand_page b ON b.kind = 'series' AND b.ref = s.id
			GROUP BY s.publisher`),
	]);

	/** @type {Record<string, any>} */
	const page = {};
	for (const r of /** @type {any[]} */ (pages.results ?? [])) page[r.ref] = r;
	/** @type {Record<string, string[]>} */
	const langs = {};
	for (const r of /** @type {any[]} */ (texts.results ?? [])) (langs[r.ref] ??= []).push(r.language);
	/** @type {Record<string, any>} */
	const ser = {};
	for (const r of /** @type {any[]} */ (series.results ?? [])) ser[r.publisher] = r;

	const publishers = (/** @type {any[]} */ (pubs.results ?? [])).map((p) => ({
		name: p.name,
		show: !!page[p.name]?.show_in_shop,
		image: !!page[p.name]?.image_key,
		langs: langs[p.name] ?? [],
		series: ser[p.name]?.n ?? 0,
		series_shown: ser[p.name]?.shown ?? 0,
	}));
	return { user, publishers };
}

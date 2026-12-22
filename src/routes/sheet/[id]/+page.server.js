import { error, redirect } from '@sveltejs/kit';
import { getSheet, getTranslations, getImages, getVideos, getArticles, getGlobalLabels, listCtaVersions, getCtaVersionTranslations } from '$lib/db.js';
import { fetchSalesPrices } from '$lib/server/rackbeat.js';
import { getBadgesForSku } from '$lib/server/awards.js';
import { listTaxonomy, productCategoryIds, CATEGORY_LANGS } from '$lib/server/categories.js';
import { getStockMeta } from '$lib/server/mcpProducts.js';
import { MARKETS, resolvePublisherForSku, getPublisherMarkets, getProductWebshop } from '$lib/server/webshopMarkets.js';
import { LANGUAGES } from '$lib/languages.js';
import { listRelationTypes, relationsForSku } from '$lib/server/relations.js';


export async function load({ params, url, platform }) {
	const db = platform?.env?.DB;
	if (!db) error(500, 'DB unavailable');

	const sheet = await getSheet(db, params.id);
	if (!sheet) {
		// The B2B shop's staff corner only knows the SKU: /sheet/<SKU> opens that
		// product's sheet (the newest one, as the shop feed picks).
		const bySku = await db.prepare('SELECT id FROM sales_sheets WHERE lower(trim(sku)) = lower(trim(?)) ORDER BY updated_at DESC LIMIT 1').bind(params.id).first();
		if (bySku?.id) redirect(307, `/sheet/${encodeURIComponent(String(bySku.id))}${url.search}`);
		error(404, 'Sheet not found');
	}

	const apiKey = platform?.env?.RACKBEAT_API_KEY;
	const [allTranslations, images, contentImages, contextImages, rawVideos, rawArticles, globalLabels, ctaVersions, salesPrices] = await Promise.all([
		getTranslations(db, params.id),
		getImages(db, params.id),                 // people-playing grid
		getImages(db, params.id, 'content'),      // webshop content images
		getImages(db, params.id, 'context'),      // context photos
		getVideos(db, params.id),
		getArticles(db, params.id),
		getGlobalLabels(db),
		listCtaVersions(db),
		fetchSalesPrices(sheet.sku, apiKey),
	]);
	// markets: stored JSON string | null (null = all). Parse for the client.
	const parseMkts = (v) => { if (v == null) return null; try { return JSON.parse(v); } catch { return null; } };
	const videos = rawVideos.map((v) => ({ ...v, markets: parseMkts(v.markets) }));
	const articles = rawArticles.map((a) => ({ ...a, markets: parseMkts(a.markets) }));
	const awardBadges = await getBadgesForSku(db, sheet.sku, new Date().toISOString().slice(0, 10));

	// Category tagging (SALES_DB — shared prod taxonomy, read by the shop feed)
	const salesDb = platform?.env?.SALES_DB;
	const [categoryGroups, categorySelected] = salesDb
		? await Promise.all([listTaxonomy(salesDb), productCategoryIds(salesDb, sheet.sku)])
		: [[], []];

	// Webshop market licensing (SALES_DB): resolve publisher → its licensed
	// markets, plus this product's publish state.
	const publisherName = salesDb ? await resolvePublisherForSku(salesDb, sheet.sku) : null;
	const [allowedMarkets, productWebshop] = salesDb
		? await Promise.all([getPublisherMarkets(salesDb, publisherName), getProductWebshop(salesDb, sheet.sku)])
		: [[], { publishedMarkets: null, overrideLicense: false }];

	// Inject selected CTA version's translations into globalLabels
	if (sheet.cta_version_id) {
		const ctaT = await getCtaVersionTranslations(db, sheet.cta_version_id);
		globalLabels['cta'] = ctaT;
	} else {
		delete globalLabels['cta'];
	}

	const stockMeta = await getStockMeta(db).catch(() => null);

	// Product relations (app DB). Empty until migration 0130 is applied.
	const [relationTypes, relations] = await Promise.all([
		listRelationTypes(db).catch(() => []),
		relationsForSku(db, String(sheet.sku ?? '').trim()).catch(() => ({ outgoing: [], incoming: [] }))
	]);

	const primaryLanguage = sheet.primary_language ?? 'en';
	const lang = url.searchParams.get('lang') ?? primaryLanguage;

	return {
		sheet,
		allTranslations,
		translations: allTranslations[lang] ?? {},
		baseTranslations: allTranslations[primaryLanguage] ?? {},
		images,
		contentImages,
		contextImages,
		videos,
		articles,
		language: lang,
		primaryLanguage,
		languages: LANGUAGES,
		globalLabels,
		ctaVersions,
		salesPrices,
		awardBadges,
		categoryGroups,
		categorySelected,
		categoryLangs: CATEGORY_LANGS,
		webshopMarkets: MARKETS,
		webshopPublisher: publisherName,
		webshopAllowed: allowedMarkets,
		webshopPublished: productWebshop.publishedMarkets,
		webshopOverride: productWebshop.overrideLicense,
		webshopUpdatedBy: productWebshop.updatedBy ?? null,
		webshopUpdatedAt: productWebshop.updatedAt ?? null,
		// Languages this sheet has real text in (short description or a bullet) —
		// the editor warns when a market is published without texts in its language.
		textLangs: Object.entries(allTranslations).filter(([, tr]) => Object.entries(tr ?? {}).some(([k, v]) => (k === 'product_description' || k.startsWith('usp_')) && String(v ?? '').trim())).map(([l]) => l),
		stockMeta,
		relationTypes,
		relations,
	};
}

/**
 * hubspot-sales-sync
 *
 * Daily mirror of HubSpot "Closed Won" + auto_imported deals into the
 * portal-db `sales_deals` table, for the portal's Sales Stats dashboard.
 *
 * READ-ONLY against HubSpot. The only writes are to our own D1 table.
 *
 * Triggers:
 *   - daily cron   -> refresh current+previous year, then incremental sweep of
 *                     anything edited since the last run (catches corrections to
 *                     older deals: changed amount / close date).
 *   - monthly cron -> full reconcile of all years (also catches deletions /
 *                     un-wins of old deals).
 *   - HTTP GET/POST with `Authorization: Bearer <SYNC_SECRET>` -> manual run
 *       ?year=2024        single year (handy for testing / backfill)
 *       ?since=2025       full refresh from that year onward
 *       ?incremental=1    sweep deals modified since last run (?modifiedSince=ISO to override)
 *       ?reconcile=1      full re-sync of all years
 *       ?barredcustomers=1  Rackbeat barred customers → rb_barred_customers now (also hourly at :15); &dry=1 previews
 *       ?stock=1          Rackbeat stock + data fields → sales_sheets now (also the 10-minute cron);
 *                         &dry=1 previews without writing, &chunk=N game-field slice size
 */

const HS = 'https://api.hubapi.com';
const MONTHLY_CRON = '0 3 1 * *';
// Every 10 minutes (:05, :15 … :55): Rackbeat stock + barred → sheets. Only the
// :15 run also reads the next slice of game fields (one Rackbeat call per product).
const STOCK_CRON = '5-55/10 * * * *';
/** Game-field slice for a stock run at this time: the full slice once an hour (:15), else none. */
const stockRunChunk = (scheduledTime) => (new Date(scheduledTime ?? Date.now()).getUTCMinutes() === 15 ? FIELD_CHUNK : 0);

/** Shift a YYYY-MM-DD string by n days (UTC). */
function addDaysYmd(s, n) {
	const d = new Date(s + 'T00:00:00Z');
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
}

// Deal properties we pull from HubSpot.
const DEAL_PROPS = [
	'dealname',
	'closedate',
	'amount_in_home_currency', // amount converted to the account home currency (DKK)
	'amount',                  // raw amount in the deal's own currency
	'deal_currency_code',
	'pipeline',
	'dealstage',
	'hs_lastmodifieddate',
	'associatedcompanyid', // the deal's PRIMARY company (preferred over the association list)
	'rackbeat_id', // links the deal to its Rackbeat order/invoice/credit note
	'forecast_start_date', // forecast deals only
	'forecast_end_date',
];

// Forecast pipeline stages (same Sales Pipeline as closed deals).
const FORECAST_STAGES = ['961100990', '5037397224']; // [0] Forecasting, Expired Forecast

// Line-item properties fetched for the incremental sync (internal names).
const LINE_ITEM_PROPS = [
	'hs_sku', 'name', 'price', 'discount', 'amount', // amount = "Net price"
	'line_item_revenue_in_company_currency', 'hs_line_item_currency_code',
	'quantity', 'quantity_log_create', 'quantity_log_start', 'hs_lastmodifieddate',
];

/** Leading alpha of a SKU, uppercased (publisher grouping key); null if none. */
function skuPrefix(sku) {
	if (!sku) return null;
	const m = String(sku).match(/^[A-Za-z]+/);
	return m ? m[0].toUpperCase() : null;
}

// Company properties (the "customer level" data).
const COMPANY_PROPS = ['name', 'country', 'customer_group', 'customer_color', 'hubspot_owner_id', 'notes_last_contacted', 'rackbeat_id'];

/** HubSpot date/datetime → YYYY-MM-DD (handles ISO strings and epoch-ms). */
function hsYmd(v) {
	if (!v) return null;
	const s = String(v);
	if (/^\d{12,}$/.test(s)) return new Date(Number(s)).toISOString().slice(0, 10); // epoch ms
	return s.slice(0, 10); // ISO 8601
}

export default {
	async scheduled(event, env, ctx) {
		// Rackbeat stock → Sales Sheets, every 10 minutes. Kept apart from the sales-sync
		// alerting (that checks sales_sync_meta and would re-alert every run).
		if (event?.cron === STOCK_CRON) {
			ctx.waitUntil(syncRackbeatStock(env, { chunk: stockRunChunk(event.scheduledTime) }));
			// Once an hour (:15): which customers are barred in Rackbeat.
			if (stockRunChunk(event.scheduledTime)) ctx.waitUntil(syncBarredCustomers(env));
			return;
		}
		ctx.waitUntil(runScheduledWithAlert(event, env));
	},

	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		// Rest Check webhook — Rackbeat order.created. Verified by the Rackbeat
		// webhook token (NOT the SYNC_SECRET bearer), so it sits before auth.
		if (url.pathname === '/rest-check/webhook') {
			return handleRestWebhook(request, env, ctx);
		}

		const auth = request.headers.get('Authorization') || '';
		const token = auth.replace(/^Bearer\s+/i, '');
		if (!env.SYNC_SECRET || token !== env.SYNC_SECRET) {
			return json({ error: 'Unauthorized' }, 401);
		}
		try {
			// Manual Rest Check run (portal → worker), same logic as the webhook.
			if (url.searchParams.get('restcheck') === 'run') {
				const body = await request.json().catch(() => ({}));
				const orderNumber = String(body.order_number ?? '').trim();
				if (!orderNumber) return json({ error: 'order_number required' }, 400);
				const out = await processRackbeatOrder(env, orderNumber, { source: body.source || 'manual', sendEmail: body.send_email !== false });
				return json(out);
			}
			// Price Sync — correct a deal's line-item prices to the customer's custom prices.
			if (url.searchParams.get('pricesync') === 'run') {
				const body = await request.json().catch(() => ({}));
				const dealId = String(body.deal_id ?? '').trim();
				if (!dealId) return json({ error: 'deal_id required' }, 400);
				const out = await processDealPricing(env, dealId, { apply: body.apply === true, userEmail: body.user_email || null });
				return json(out);
			}
			if (url.searchParams.get('stock') === '1') {
				const dry = url.searchParams.get('dry') === '1';
				const chunk = url.searchParams.has('chunk') ? Number(url.searchParams.get('chunk')) : undefined;
				return json({ ok: true, ...(await syncRackbeatStock(env, { dry, chunk })) });
			}
			if (url.searchParams.get('barredcustomers') === '1') {
				return json({ ok: true, ...(await syncBarredCustomers(env, { dry: url.searchParams.get('dry') === '1' })) });
			}
			if (url.searchParams.get('forecast') === '1') {
				return json({ ok: true, ...(await syncForecastDeals(env)) });
			}
			if (url.searchParams.get('lineimport') === '1') {
				const body = await request.json().catch(() => ({}));
				const rows = Array.isArray(body.rows) ? body.rows : [];
				if (!rows.length) return json({ ok: false, error: 'rows[] required' }, 400);
				return json({ ok: true, inserted: await importLineItems(env, rows) });
			}
			if (url.searchParams.get('lineitems') === '1') {
				const from = url.searchParams.get('from');
				const to = url.searchParams.get('to');
				if (from && to) {
					// Window backfill: refresh line items for closed deals closing in [from,to).
					// Use small windows (≤ ~a quarter) to stay under the subrequest cap.
					const maps = await resolvePublisherMaps(env);
					const deals = (await env.DB.prepare('SELECT deal_id, company_id, close_date, amount_raw, amount_dkk, currency, rackbeat_id FROM sales_deals WHERE close_date >= ? AND close_date < ?').bind(from, to).all()).results || [];
					const res = await refreshLineItemsForDeals(env, deals, 'closed', maps);
					return json({ ok: true, window: `${from} → ${to}`, ...res });
				}
				const since = url.searchParams.get('since') || (await getMeta(env.DB))?.last_run || null;
				return json({ ok: true, ...(await syncLineItems(env, since)) });
			}
			if (url.searchParams.get('cnlines') === '1') {
				// One-time backfill: pull real negative line items from Rackbeat for
				// existing credit-note deals (rackbeat_id CN-…). Paged so each run stays
				// well under the subrequest cap — loop with offset until next_offset=null.
				const maps = await resolvePublisherMaps(env);
				const limit = Math.min(parseInt(url.searchParams.get('limit') || '150', 10) || 150, 400);
				const offset = parseInt(url.searchParams.get('offset') || '0', 10) || 0;
				const from = url.searchParams.get('from');
				const to = url.searchParams.get('to');
				const where = from && to ? "rackbeat_id LIKE 'CN-%' AND close_date >= ? AND close_date < ?" : "rackbeat_id LIKE 'CN-%'";
				const binds = from && to ? [from, to, limit, offset] : [limit, offset];
				const deals = (await env.DB.prepare(
					`SELECT deal_id, company_id, close_date, amount_raw, amount_dkk, currency, rackbeat_id FROM sales_deals WHERE ${where} ORDER BY close_date, deal_id LIMIT ? OFFSET ?`
				).bind(...binds).all()).results || [];
				const res = await refreshLineItemsForDeals(env, deals, 'closed', maps);
				return json({ ok: true, scanned: deals.length, offset, next_offset: deals.length === limit ? offset + limit : null, ...res });
			}
			if (url.searchParams.get('props')) {
				// Diagnostic: list properties whose name/label matches a term.
				// &obj=line_items (or deals, default) selects the object type.
				const term = url.searchParams.get('props').toLowerCase();
				const obj = url.searchParams.get('obj') || 'deals';
				const data = await hsGet(env, `${HS}/crm/v3/properties/${obj}`);
				const hits = (data.results || [])
					.filter((p) => p.name.toLowerCase().includes(term) || (p.label || '').toLowerCase().includes(term))
					.map((p) => ({ name: p.name, label: p.label, type: p.type }));
				return json({ term, matches: hits });
			}
			if (url.searchParams.get('counts') === '1') {
				// Diagnostic: how many Closed-Won deals (2024+) exist with vs without
				// auto_imported — i.e. how much revenue our sync currently excludes.
				const since = String(Date.UTC(2024, 0, 1));
				const count = async (filters) => {
					const data = await hsPost(env, `${HS}/crm/v3/objects/deals/search`, { filterGroups: [{ filters }], properties: ['dealname'], limit: 1 });
					return data.total ?? 0;
				};
				const base = [
					{ propertyName: 'hs_is_closed_won', operator: 'EQ', value: 'true' },
					{ propertyName: 'closedate', operator: 'GTE', value: since },
				];
				const won = await count(base);
				const wonAuto = await count([...base, { propertyName: 'auto_imported', operator: 'EQ', value: 'true' }]);
				return json({ won_2024plus: won, won_auto_imported_2024plus: wonAuto, won_not_auto_imported: won - wonAuto });
			}
			if (url.searchParams.get('fix') === '1') {
				const body = await request.json().catch(() => ({}));
				const dealIds = Array.isArray(body.dealIds) ? body.dealIds.map(String) : [];
				const field = body.field;
				if (!dealIds.length || !['date', 'amount', 'currency', 'all'].includes(field)) {
					return json({ ok: false, error: 'dealIds[] and field (date|amount|currency|all) required' }, 400);
				}
				return json({ ok: true, ...(await runFix(env, dealIds, field)) });
			}
			if (url.searchParams.get('verify') === '1') {
				const from = url.searchParams.get('from'); // deal close_date >= (YYYY-MM-DD)
				const to = url.searchParams.get('to'); //   deal close_date <  (YYYY-MM-DD, exclusive)
				if (!from || !to) return json({ ok: false, error: 'from & to (YYYY-MM-DD) required' }, 400);
				// Invoice window is deliberately DECOUPLED from the deal window. An
				// invoice is only ever dated at/after the deal closes and can lag by
				// months, so we index invoices from a month before the period up to
				// today — otherwise a late invoice is missed and the deal is wrongly
				// flagged "not_found" (which also hides real amount/date mismatches).
				const today = new Date().toISOString().slice(0, 10);
				const invTo = to > today ? to : today;
				const range = { dealFrom: from, dealTo: to, invFrom: addDaysYmd(from, -31), invTo, label: `${from} → ${to}` };
				// &force=1 re-resolves every deal, ignoring the invoice cache (use after
				// a partial-shipment invoice may have been added to an already-resolved order).
				const force = url.searchParams.get('force') === '1';
				// &bulk=1 (curl/cron only — no edge timeout) warms the cache with one
				// window fetch for a large first backfill instead of per-deal lookups.
				const bulk = url.searchParams.get('bulk') === '1';
				return json({ ok: true, ...(await runVerification(env, range, { force, bulk })) });
			}
			let summary;
			if (url.searchParams.get('reconcile') === '1') {
				summary = await runSync(env, {});
			} else if (url.searchParams.get('recent')) {
				// Quick refresh (portal "Sync now"): only deals closing in the last N days.
				const days = Math.min(Math.max(parseInt(url.searchParams.get('recent'), 10) || 30, 1), 92);
				summary = await runSync(env, { sinceDate: new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) });
			} else if (url.searchParams.get('incremental') === '1') {
				const since = url.searchParams.get('modifiedSince') || (await getMeta(env.DB))?.last_run || null;
				summary = await incrementalSync(env, since);
			} else {
				const yearParam = url.searchParams.get('year');
				const sinceParam = url.searchParams.get('since');
				const opts = yearParam
					? { onlyYear: parseInt(yearParam, 10) }
					: sinceParam
					? { sinceYear: parseInt(sinceParam, 10) }
					: {};
				summary = await runSync(env, opts);
			}
			return json({ ok: true, ...summary });
		} catch (e) {
			return json({ ok: false, error: e?.message ?? String(e) }, 500);
		}
	},
};

/**
 * Run the scheduled sync and email an alert (Resend) if it fails — either by
 * throwing, or by leaving sales_sync_meta in an 'error' state. Needs ALERT_EMAIL
 * set (recipient); reuses the Rest Check RESEND_API_KEY / RESEND_FROM. A run that
 * never fires at all can't alert itself — pair this with Cloudflare's Cron Trigger
 * failure notifications in the dashboard for that case.
 */
async function runScheduledWithAlert(event, env) {
	try {
		await handleScheduled(event, env);
	} catch (e) {
		await alertSyncFailure(env, e?.message ?? String(e)).catch(() => {});
		throw e;
	}
	try {
		const meta = await getMeta(env.DB);
		if (meta?.status === 'error') await alertSyncFailure(env, meta.message || 'sync reported an error');
	} catch (_) { /* alerting is best-effort */ }
}

/** Email a sync-failure alert via Resend. No-op unless RESEND_API_KEY + RESEND_FROM + ALERT_EMAIL are set. */
async function alertSyncFailure(env, detail) {
	const to = env.ALERT_EMAIL;
	const from = env.RESEND_FROM;
	if (!env.RESEND_API_KEY || !to || !from) return false;
	const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
	const when = new Date().toISOString();
	const subject = `⚠️ Sales sync FAILED — ${when.slice(0, 10)}`;
	const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:640px;color:#18181B">
		<h2 style="margin:0 0 10px">Sales Stats sync failed</h2>
		<p style="margin:0 0 8px">The HubSpot → portal sales sync did not complete successfully. Stats views will show a red “Sync error” chip until the next good run.</p>
		<p style="margin:0 0 8px"><b>When:</b> ${esc(when)}<br><b>Detail:</b> ${esc(detail)}</p>
		<p style="margin:0 0 6px">Re-run a full reconcile manually:</p>
		<pre style="background:#F6F6F6;padding:10px;border-radius:8px;font-size:12px;white-space:pre-wrap">curl "https://hubspot-sales-sync.glen-16a.workers.dev/?reconcile=1" -H "Authorization: Bearer $SYNC_SECRET"</pre>
	</div>`;
	try {
		const res = await fetch('https://api.resend.com/emails', {
			method: 'POST',
			headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ from, to: [to], subject, html }),
		});
		return res.ok;
	} catch {
		return false;
	}
}

async function handleScheduled(event, env) {
	const currentYear = new Date().getUTCFullYear();
	const prev = (await getMeta(env.DB))?.last_run || null;
	if (event?.cron === MONTHLY_CRON) {
		await runSync(env, {}); // monthly full reconcile (catches deletions / un-wins)
		await syncForecastDeals(env);
		await syncLineItems(env, prev);
		return;
	}
	// Daily: refresh the active window, then sweep anything edited since last run.
	await runSync(env, { sinceYear: currentYear - 1 });
	const inc = await incrementalSync(env, prev);
	await syncForecastDeals(env); // small set; refresh the forecast mirror daily
	await syncLineItems(env, prev, inc?.modifiedIds); // line items for changed deals + all forecast
}

async function runSync(env, { onlyYear, sinceYear, sinceDate }) {
	const started = new Date().toISOString();
	await setMeta(env.DB, { status: 'running', message: `started ${started}`, last_run: started });

	try {
		const startYear = onlyYear ?? sinceYear ?? parseInt(env.START_YEAR || '2024', 10);
		const endYear = onlyYear ?? new Date().getUTCFullYear();

		const deals = [];
		if (sinceDate) {
			// Short window (YYYY-MM-DD, UTC midnight → now): one small query.
			deals.push(...(await fetchDealsClosedBetween(env, Date.parse(`${sinceDate}T00:00:00Z`), null)));
		} else {
			// Gather deals year-by-year to stay under HubSpot Search's 10k-per-query cap.
			for (let year = startYear; year <= endYear; year++) {
				const yearDeals = await fetchDealsForYear(env, year);
				deals.push(...yearDeals);
			}
		}

		const { rows, companyCount } = await enrichDeals(env, deals);
		await writeRows(env.DB, rows, { onlyYear, sinceYear, sinceDate });

		const finished = new Date().toISOString();
		await setMeta(env.DB, {
			status: 'ok',
			last_run: finished,
			// A short-window run only saw part of the mirror — keep the full count.
			...(sinceDate ? {} : { deal_count: rows.length }),
			message: sinceDate ? `synced deals since ${sinceDate}: ${rows.length} deals` : onlyYear ? `synced year ${onlyYear}: ${rows.length} deals` : `synced ${rows.length} deals`,
		});
		return { deals: rows.length, companies: companyCount, ...(sinceDate ? { since: sinceDate } : { years: `${startYear}-${endYear}` }) };
	} catch (e) {
		await setMeta(env.DB, { status: 'error', message: e?.message ?? String(e) });
		throw e;
	}
}

/**
 * Incremental sweep: upsert every Closed-Won + auto_imported deal modified since
 * `sinceIso` (previous run), regardless of year — so corrections to older deals
 * (amount / close date) land in the mirror. Upsert-only, never deletes.
 */
async function incrementalSync(env, sinceIso) {
	// Watermark = previous run minus a 2h overlap buffer (fallback: 2 days back).
	const base = sinceIso ? Date.parse(sinceIso) : Date.now() - 2 * 86400000;
	const sinceMs = (Number.isFinite(base) ? base : Date.now() - 2 * 86400000) - 2 * 3600 * 1000;

	try {
		const deals = await fetchModifiedDeals(env, sinceMs);
		if (!deals.length) {
			const finished = new Date().toISOString();
			await setMeta(env.DB, { status: 'ok', last_run: finished, message: `incremental: no changes since ${new Date(sinceMs).toISOString()}` });
			return { incremental: true, changed: 0, since: new Date(sinceMs).toISOString(), modifiedIds: [] };
		}
		const { rows } = await enrichDeals(env, deals);
		await insertRows(env.DB, rows);
		const finished = new Date().toISOString();
		await setMeta(env.DB, { status: 'ok', last_run: finished, message: `incremental: upserted ${rows.length} changed deals` });
		return { incremental: true, changed: rows.length, since: new Date(sinceMs).toISOString(), modifiedIds: deals.map((d) => d.id) };
	} catch (e) {
		await setMeta(env.DB, { status: 'error', message: `incremental failed: ${e?.message ?? String(e)}` });
		throw e;
	}
}

/**
 * Resolve owners + primary company for a set of deals and build D1 rows.
 * @returns {{ rows: object[], companyCount: number }}
 */
async function enrichDeals(env, deals) {
	if (!deals.length) return { rows: [], companyCount: 0 };
	const owners = await fetchOwners(env);
	const dealCompany = await fetchDealCompanyAssociations(env, deals.map((d) => d.id));
	// Prefer the deal's PRIMARY company (associatedcompanyid). The association
	// list can include stale extra links (e.g. an old company left attached when
	// a deal is moved), and picking the first of those mis-attributes revenue.
	const chosen = {};
	for (const d of deals) chosen[d.id] = (d.properties?.associatedcompanyid || dealCompany[d.id]) || null;
	const companyIds = [...new Set(Object.values(chosen).filter(Boolean))];
	const companies = await fetchCompanies(env, companyIds);
	const rows = deals.map((d) => {
		const p = d.properties || {};
		const companyId = chosen[d.id] || null;
		const c = (companyId && companies[companyId]) || {};
		const owner = c.hubspot_owner_id ? owners[c.hubspot_owner_id] : null;
		const country = c.country || '';
		return {
			deal_id: d.id,
			deal_name: p.dealname || null,
			close_date: p.closedate ? String(p.closedate).slice(0, 10) : null,
			amount_dkk: num(p.amount_in_home_currency),
			amount_raw: num(p.amount),
			currency: p.deal_currency_code || null,
			pipeline: p.pipeline || null,
			dealstage: p.dealstage || null,
			company_id: companyId,
			company_name: c.name || null,
			company_rackbeat_id: String(c.rackbeat_id ?? '').trim() || null, // Rackbeat customer number
			owner_email: owner?.email || null,
			owner_name: owner?.name || null,
			country: country || null,
			market: marketFromCountry(country),
			customer_group: c.customer_group || null,
			customer_level: c.customer_color || null,
			last_contacted: hsYmd(c.notes_last_contacted),
			rackbeat_id: p.rackbeat_id || null,
			updated_at: p.hs_lastmodifieddate ? String(p.hs_lastmodifieddate) : null,
			forecast_start_date: hsYmd(p.forecast_start_date),
			forecast_end_date: hsYmd(p.forecast_end_date),
		};
	});
	return { rows, companyCount: companyIds.length };
}

// ---- Rackbeat verification (amount & close date vs Rackbeat invoices) --------

const RB = 'https://app.rackbeat.com/api';
const AMOUNT_TOLERANCE = 0.5; // kr, absorbs rounding
// Above this many unresolved deals, one bulk window fetch beats N targeted calls.
const BULK_THRESHOLD = 80;

/** Shared Rackbeat GET with timeout + retry (honours 429 backoff). */
async function rbGet(env, path, tries = 4) {
	const headers = { Authorization: `Bearer ${env.RACKBEAT_API_KEY}`, Accept: 'application/json' };
	for (let a = 0; a < tries; a++) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 20000);
		try {
			const res = await fetch(`${RB}${path}`, { headers, signal: ctrl.signal });
			clearTimeout(timer);
			if (res.status === 429) { await sleep(1000 * (a + 1)); continue; }
			if (!res.ok) return null;
			return await res.json();
		} catch (_e) {
			clearTimeout(timer);
			await sleep(500 * (a + 1));
		}
	}
	return null;
}

/** Compact invoice record used for matching + caching. */
function invRecord(inv) {
	return {
		number: inv.number,
		invoice_date: inv.invoice_date,
		total_subtotal: inv.total_subtotal,
		currency: inv.currency,
		currency_rate: inv.currency_rate,
		is_creditnote: inv.is_creditnote,
	};
}

/**
 * Targeted invoice lookup — NO date window, so a late invoice is never missed.
 * Order refs → Rackbeat's order_number filter; IN-/CN- refs → search by number.
 */
async function fetchInvoicesByOrder(env, ref) {
	if (ref.startsWith('IN-') || ref.startsWith('CN-')) {
		const num = ref.slice(3);
		const body = await rbGet(env, `/customer-invoices?limit=100&search=${encodeURIComponent(num)}`);
		return (body?.customer_invoices || []).filter((i) => String(i.number) === num).map(invRecord);
	}
	const body = await rbGet(env, `/customer-invoices?limit=100&order_number=${encodeURIComponent(ref)}`);
	return (body?.customer_invoices || []).map(invRecord);
}

/** Reduce a set of invoices into the figures we verify + cache. */
function figuresFromInvoices(invs) {
	if (!invs || !invs.length) return null;
	return {
		numbers: invs.map((i) => i.number),
		subtotal: invs.reduce((s, i) => s + (i.total_subtotal || 0), 0),
		dates: invs.map((i) => i.invoice_date),
		currency: invs[0].currency || null,
		currency_rate: invs[0].currency_rate ?? null,
	};
}

/** Load cached invoice figures for a set of rackbeat_ids. */
async function loadInvoiceCache(env, ids) {
	const map = new Map();
	const STALE_MS = 14 * 86400 * 1000; // re-attempt not-found deals after 14 days
	const now = Date.now();
	for (const batch of chunks([...new Set(ids)], 100)) {
		const ph = batch.map(() => '?').join(',');
		const rows = await env.DB.prepare(`SELECT * FROM resolved_invoices WHERE rackbeat_id IN (${ph})`).bind(...batch).all();
		for (const r of rows.results || []) {
			const numbers = r.invoice_numbers ? String(r.invoice_numbers).split(',') : [];
			if (numbers.length === 0) {
				// Not-found sentinel: keep as a cache hit only while fresh, so a late
				// invoice is re-checked after the TTL (found invoices never expire).
				const age = now - Date.parse(r.resolved_at || '');
				if (!(age >= 0) || age > STALE_MS) continue;
			}
			map.set(r.rackbeat_id, {
				numbers,
				subtotal: r.subtotal,
				dates: r.invoice_dates ? String(r.invoice_dates).split(',') : [],
				currency: r.currency,
				currency_rate: r.currency_rate,
			});
		}
	}
	return map;
}

/** Upsert resolved invoice figures. entries: [{rackbeat_id, figures}]. */
async function saveInvoiceCache(env, entries) {
	const now = new Date().toISOString();
	const sql = `INSERT OR REPLACE INTO resolved_invoices (rackbeat_id, invoice_numbers, subtotal, invoice_dates, currency, currency_rate, resolved_at) VALUES (?,?,?,?,?,?,?)`;
	for (const batch of chunks(entries, 50)) {
		await env.DB.batch(batch.map((e) => {
			const f = e.figures; // null = not-found sentinel (empty invoice_numbers)
			return env.DB.prepare(sql).bind(
				e.rackbeat_id, f ? f.numbers.join(',') : '', f ? f.subtotal : null, f ? f.dates.join(',') : '', f ? f.currency : null, f ? (f.currency_rate ?? null) : null, now
			);
		}));
	}
}

/** Write resolved invoice numbers to the HubSpot deal's `invoice_id` property. */
async function writeInvoiceIds(env, updates) {
	let written = 0;
	for (const batch of chunks(updates, 100)) {
		const inputs = batch.map((u) => ({ id: u.dealId, properties: { invoice_id: u.invoiceId } }));
		try {
			await hsPost(env, `${HS}/crm/v3/objects/deals/batch/update`, { inputs });
			written += inputs.length;
		} catch (_batchErr) {
			// A batch fails atomically (e.g. a unique-constraint clash). Fall back
			// to per-item so good writes still land and only the clash is skipped.
			for (const inp of inputs) {
				try { await hsPatch(env, `${HS}/crm/v3/objects/deals/${inp.id}`, { properties: inp.properties }); written++; }
				catch (e) { console.log(`invoice_id write failed for deal ${inp.id}: ${String(e?.message ?? e).slice(0, 160)}`); }
			}
		}
	}
	return written;
}

/**
 * Bulk-fetch all customer invoices since 2023-12 and index them by invoice
 * number and by linked order number. Pages fetched in parallel batches.
 */
async function fetchAllInvoices(env, invFrom, invTo) {
	const headers = { Authorization: `Bearer ${env.RACKBEAT_API_KEY}`, Accept: 'application/json' };
	const base = `/customer-invoices?limit=100&date_from=${encodeURIComponent(invFrom + ' 00:00:00')}&date_to=${encodeURIComponent(invTo + ' 23:59:59')}`;
	// Timeout + retry each page; a hung request must not stall the whole run.
	const rbFetchJson = async (url, tries = 4) => {
		for (let a = 0; a < tries; a++) {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 20000);
			try {
				const res = await fetch(url, { headers, signal: ctrl.signal });
				clearTimeout(timer);
				if (res.status === 429) { await sleep(1000 * (a + 1)); continue; }
				if (!res.ok) return null;
				return await res.json();
			} catch (_e) {
				clearTimeout(timer);
				await sleep(500 * (a + 1));
			}
		}
		console.log(`invoices: page failed after retries: ${url}`);
		return null;
	};
	const getPage = async (p) => {
		const b = await rbFetchJson(`${RB}${base}&page=${p}`);
		return b?.customer_invoices || [];
	};

	const byNumber = new Map();
	const byOrder = new Map();
	const add = (inv) => {
		const rec = {
			number: inv.number,
			invoice_date: inv.invoice_date,
			total_subtotal: inv.total_subtotal,
			currency: inv.currency,
			currency_rate: inv.currency_rate,
			is_creditnote: inv.is_creditnote,
		};
		byNumber.set(String(inv.number), rec);
		for (const o of inv.orders || []) {
			const k = String(o);
			if (!byOrder.has(k)) byOrder.set(k, []);
			byOrder.get(k).push(rec);
		}
	};

	const first = await rbFetchJson(`${RB}${base}&page=1`);
	if (!first) throw new Error('Rackbeat invoices page 1 failed');
	const totalPages = first.pages || 1;
	for (const inv of first.customer_invoices || []) add(inv);

	const BATCH = 6;
	for (let start = 2; start <= totalPages; start += BATCH) {
		const pages = [];
		for (let p = start; p < Math.min(start + BATCH, totalPages + 1); p++) pages.push(p);
		const results = await Promise.all(pages.map(getPage));
		for (const arr of results) for (const inv of arr) add(inv);
	}
	return { byNumber, byOrder, invoiceCount: byNumber.size };
}

/**
 * Verify every deal's amount + close date against its Rackbeat invoice.
 * Match: IN-/CN- by invoice number; plain by linked order number.
 * Amount = amount_raw vs invoice total_subtotal (own currency, ±0.5).
 * Date = close_date vs invoice_date (exact). Stores only discrepancies.
 */
async function runVerification(env, range, opts = {}) {
	if (!env.RACKBEAT_API_KEY) throw new Error('No RACKBEAT_API_KEY on worker');
	await setVerifyStatus(env.DB, 'running');

	const tStart = Date.now();
	const dealsRes = await env.DB
		.prepare(
			`SELECT deal_id, deal_name, rackbeat_id, close_date, amount_raw, amount_dkk, currency, owner_name, company_name
			 FROM sales_deals WHERE rackbeat_id IS NOT NULL AND rackbeat_id != '' AND close_date >= ? AND close_date < ?`
		)
		.bind(range.dealFrom, range.dealTo)
		.all();
	const deals = dealsRes.results || [];

	// Resolve invoice figures. Cache hits (incl. not-found sentinels) cost 0
	// Rackbeat calls. Unresolved deals are resolved by targeted order_number /
	// invoice-number lookups — NO date window, so late invoices are never missed.
	// Work is TIME-BUDGETED so a single request stays well under Cloudflare's
	// ~100s edge timeout; if not everything fits, we return {partial:true} and
	// the client calls again (each call caches more — resumable). `opts.bulk`
	// (curl/cron only, no edge timeout) uses one window fetch to warm the cache
	// cheaply for a large first backfill.
	const cache = opts.force ? new Map() : await loadInvoiceCache(env, deals.map((d) => d.rackbeat_id));
	const unresolved = deals.filter((d) => !cache.has(d.rackbeat_id));
	const bulk = (opts.bulk && unresolved.length > BULK_THRESHOLD) ? await fetchAllInvoices(env, range.invFrom, range.invTo) : null;

	const SENTINEL = { numbers: [], subtotal: null, dates: [], currency: null, currency_rate: null };
	// Interactive calls MUST return well under the portal Pages Function's wall-clock
	// limit — empirically a ~16s worker call makes Cloudflare kill the portal Function
	// and return a raw 502 ("Host: Error") before the worker's reply is delivered. Keep
	// each call short (the UI resumes on {partial:true}, caching more each time).
	const budgetMs = opts.budgetMs ?? 6000;
	const newly = [];
	const hsWrites = [];
	let attempted = 0;
	const resolveOne = async (d) => {
		const rid = d.rackbeat_id;
		const isDoc = rid.startsWith('IN-') || rid.startsWith('CN-');
		let invs = null;
		if (bulk) {
			if (isDoc) { const inv = bulk.byNumber.get(rid.slice(3)); invs = inv ? [inv] : []; }
			else invs = (bulk.byOrder.get(rid) || []).filter((i) => !i.is_creditnote);
		}
		if (!invs || !invs.length) {
			const found = await fetchInvoicesByOrder(env, rid);
			invs = isDoc ? found : found.filter((i) => !i.is_creditnote);
		}
		const fig = figuresFromInvoices(invs);
		cache.set(rid, fig || SENTINEL);
		newly.push({ rackbeat_id: rid, figures: fig });
		if (fig) hsWrites.push({ dealId: d.deal_id, invoiceId: fig.numbers.join(',') });
	};
	for (let i = 0; i < unresolved.length; i += 5) {
		if (!bulk && Date.now() - tStart > budgetMs) break; // time budget (interactive)
		const slice = unresolved.slice(i, i + 5);
		await Promise.all(slice.map(resolveOne));
		attempted += slice.length;
	}
	if (newly.length) await saveInvoiceCache(env, newly);
	const written = hsWrites.length ? await writeInvoiceIds(env, hsWrites) : 0;
	const remaining = unresolved.length - attempted;
	console.log(`verify ${range.label}: ${deals.length} deals, attempted ${attempted}/${unresolved.length} (${written} invoice_ids), remaining ${remaining} in ${Date.now() - tStart}ms`);

	// Not everything resolved within the budget — persist nothing, ask the client
	// to call again. Status stays 'running' so the UI keeps its progress state.
	if (remaining > 0) {
		await setVerifyStatus(env.DB, 'running');
		return { ok: true, partial: true, checked: deals.length, resolved: deals.length - remaining, remaining, invoiceIdsWritten: written };
	}

	const issues = [];
	let ok = 0, amountMis = 0, dateMis = 0, rateMis = 0, notFound = 0, multiple = 0;
	const round4 = (x) => (x == null ? null : Math.round(x * 10000) / 10000);

	for (const d of deals) {
		const fig = cache.get(d.rackbeat_id);
		if (!fig || !fig.numbers || fig.numbers.length === 0) {
			notFound++;
			issues.push({ deal_id: d.deal_id, deal_name: d.deal_name, rackbeat_id: d.rackbeat_id, owner_name: d.owner_name, company_name: d.company_name, close_date: d.close_date, amount_raw: d.amount_raw, currency: d.currency, invoice_number: null, rb_date: null, rb_subtotal: null, hs_rate: null, rb_rate: null, rb_currency: null, amount_match: 0, date_match: 0, rate_match: 0, issue: 'not_found' });
			continue;
		}

		// Sum across invoices when an order has several (partial shipments).
		const rbSubtotal = fig.subtotal || 0;
		const amount_match = Math.abs((d.amount_raw || 0) - rbSubtotal) <= AMOUNT_TOLERANCE ? 1 : 0;
		const date_match = fig.dates.includes(d.close_date) ? 1 : 0;

		// Currency rate: HubSpot's effective rate (home DKK per unit of deal
		// currency) vs the invoice's currency_rate, exact to 4 decimals. Skipped
		// (treated as OK) when the deal has no amount or the invoice no rate.
		const rbCurrency = fig.currency || null;
		const rbRate = round4(fig.currency_rate);
		const hsRate = d.amount_raw ? round4(d.amount_dkk / d.amount_raw) : null;
		const currencyOk = !rbCurrency || !d.currency || rbCurrency === d.currency;
		const rate_match = hsRate == null || rbRate == null ? 1 : currencyOk && hsRate === rbRate ? 1 : 0;
		const multi = fig.numbers.length > 1;

		if (amount_match && date_match && rate_match) { ok++; continue; }
		if (multi) multiple++;
		if (!amount_match) amountMis++;
		if (!date_match) dateMis++;
		if (!rate_match) rateMis++;
		const parts = [];
		if (!amount_match) parts.push('amount');
		if (!date_match) parts.push('date');
		if (!rate_match) parts.push('rate');
		issues.push({
			deal_id: d.deal_id, deal_name: d.deal_name, rackbeat_id: d.rackbeat_id, owner_name: d.owner_name, company_name: d.company_name,
			close_date: d.close_date, amount_raw: d.amount_raw, currency: d.currency,
			invoice_number: fig.numbers.join(','), rb_date: fig.dates.join(','), rb_subtotal: rbSubtotal,
			hs_rate: hsRate, rb_rate: rbRate, rb_currency: rbCurrency,
			amount_match, date_match, rate_match, issue: multi ? 'multiple' : parts.join('+'),
		});
	}

	// Persist: replace issues, update meta.
	await env.DB.prepare('DELETE FROM verification_issues').run();
	const cols = ['deal_id', 'deal_name', 'rackbeat_id', 'owner_name', 'company_name', 'close_date', 'amount_raw', 'currency', 'invoice_number', 'rb_date', 'rb_subtotal', 'hs_rate', 'rb_rate', 'rb_currency', 'amount_match', 'date_match', 'rate_match', 'issue'];
	const ph = `(${cols.map(() => '?').join(',')})`;
	const sql = `INSERT OR REPLACE INTO verification_issues (${cols.join(',')}) VALUES ${ph}`;
	for (const batch of chunks(issues, 50)) {
		await env.DB.batch(batch.map((r) => env.DB.prepare(sql).bind(...cols.map((c) => r[c] ?? null))));
	}
	const finished = new Date().toISOString();
	await env.DB
		.prepare(
			`INSERT INTO verification_meta (id, last_run, checked, ok, amount_mismatch, date_mismatch, rate_mismatch, not_found, multiple, status, message)
			 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?)
			 ON CONFLICT(id) DO UPDATE SET last_run=excluded.last_run, checked=excluded.checked, ok=excluded.ok,
			   amount_mismatch=excluded.amount_mismatch, date_mismatch=excluded.date_mismatch, rate_mismatch=excluded.rate_mismatch, not_found=excluded.not_found,
			   multiple=excluded.multiple, status='ok', message=excluded.message`
		)
		.bind(finished, deals.length, ok, amountMis, dateMis, rateMis, notFound, multiple, `${range.label} · ${cache.size} invoices resolved`)
		.run();

	return { scope: range.label, checked: deals.length, ok, amount_mismatch: amountMis, date_mismatch: dateMis, rate_mismatch: rateMis, not_found: notFound, multiple, invoiceCount: cache.size, newlyResolved: newly.length, invoiceIdsWritten: written, partial: false, issues: issues.length };
}

/**
 * Fix selected deals by writing Rackbeat's values into HubSpot, then syncing
 * our DB. field = 'date' | 'amount' | 'both'. Source of truth = the stored
 * verification_issues row (rb_date / rb_subtotal).
 */
async function runFix(env, dealIds, field) {
	if (!env.HUBSPOT_TOKEN) throw new Error('No HUBSPOT_TOKEN');
	const wantDate = field === 'date' || field === 'all';
	const wantAmount = field === 'amount' || field === 'all';
	const wantCurrencies = field === 'currency' || field === 'all'; // rate + currency code
	const round4 = (x) => (x == null ? null : Math.round(x * 10000) / 10000);
	let fixed = 0, failed = 0;
	const errors = [];

	for (const id of dealIds) {
		try {
			const row = await env.DB.prepare('SELECT * FROM verification_issues WHERE deal_id = ?').bind(id).first();
			if (!row) { failed++; errors.push({ id, error: 'not in issues list' }); continue; }

			const props = {};
			if (wantDate && row.rb_date && !String(row.rb_date).includes(',')) {
				props.closedate = Date.parse(`${row.rb_date}T00:00:00Z`); // epoch ms, midnight UTC
			}
			if (wantAmount && row.rb_subtotal != null) {
				props.amount = String(row.rb_subtotal);
			}
			// Currencies: align the deal's currency with the invoice. If the code is
			// wrong, switch it (+ amount + rate); otherwise just write the rate.
			// HubSpot recomputes amount_in_home_currency from the rate/currency.
			if (wantCurrencies) {
				if (row.rb_currency && row.currency !== row.rb_currency) {
					props.deal_currency_code = row.rb_currency;
					if (row.rb_subtotal != null) props.amount = String(row.rb_subtotal);
					if (row.rb_rate != null) props.hs_exchange_rate = String(row.rb_rate);
				} else if (row.rb_rate != null) {
					props.hs_exchange_rate = String(row.rb_rate);
				}
			}
			if (!Object.keys(props).length) { failed++; errors.push({ id, error: 'nothing fixable for this field' }); continue; }

			// Write to HubSpot, then read the deal back for accurate mirror values.
			await hsPatch(env, `${HS}/crm/v3/objects/deals/${id}`, { properties: props });
			const back = await hsGet(env, `${HS}/crm/v3/objects/deals/${id}?properties=amount,amount_in_home_currency,closedate,hs_exchange_rate,deal_currency_code`);
			const p = back.properties || {};
			const newClose = p.closedate ? String(p.closedate).slice(0, 10) : row.close_date;
			const newRaw = num(p.amount);
			const newDkk = num(p.amount_in_home_currency);
			const newCur = p.deal_currency_code || row.currency;
			await env.DB.prepare('UPDATE sales_deals SET close_date = ?, amount_raw = ?, amount_dkk = ?, currency = ? WHERE deal_id = ?')
				.bind(newClose, newRaw, newDkk, newCur, id).run();

			// Re-evaluate against Rackbeat; drop the row if it now matches.
			const amtOk = row.rb_subtotal == null ? row.amount_match : Math.abs((newRaw || 0) - row.rb_subtotal) <= 0.5 ? 1 : 0;
			const dateOk = !row.rb_date || String(row.rb_date).includes(',') ? row.date_match : newClose === row.rb_date ? 1 : 0;
			const newRate = newRaw ? round4(newDkk / newRaw) : null;
			const currencyMismatch = newCur && row.rb_currency && newCur !== row.rb_currency;
			const rateOk = row.rb_rate == null || currencyMismatch || newRate == null
				? row.rate_match
				: newRate === round4(row.rb_rate) ? 1 : 0;
			if (amtOk && dateOk && rateOk && !currencyMismatch) {
				await env.DB.prepare('DELETE FROM verification_issues WHERE deal_id = ?').bind(id).run();
			} else {
				const parts = [];
				if (!amtOk) parts.push('amount');
				if (!dateOk) parts.push('date');
				if (!rateOk) parts.push('rate');
				const issue = row.issue === 'multiple' ? 'multiple' : parts.join('+');
				await env.DB.prepare('UPDATE verification_issues SET close_date = ?, amount_raw = ?, currency = ?, hs_rate = ?, amount_match = ?, date_match = ?, rate_match = ?, issue = ? WHERE deal_id = ?')
					.bind(newClose, newRaw, newCur, newRate, amtOk, dateOk, rateOk, issue, id).run();
			}
			fixed++;
		} catch (e) {
			failed++;
			errors.push({ id, error: (e?.message ?? String(e)).slice(0, 200) });
		}
	}

	await recomputeVerifyMeta(env.DB);
	return { fixed, failed, errors: errors.slice(0, 25) };
}

async function recomputeVerifyMeta(db) {
	const c = await db
		.prepare(
			`SELECT COUNT(*) total,
			        SUM(CASE WHEN amount_match=0 AND issue!='not_found' THEN 1 ELSE 0 END) amt,
			        SUM(CASE WHEN date_match=0 AND issue!='not_found' THEN 1 ELSE 0 END) dt,
			        SUM(CASE WHEN rate_match=0 AND issue!='not_found' THEN 1 ELSE 0 END) rt,
			        SUM(CASE WHEN issue='not_found' THEN 1 ELSE 0 END) nf,
			        SUM(CASE WHEN issue='multiple' THEN 1 ELSE 0 END) mu
			 FROM verification_issues`
		)
		.first();
	const meta = await db.prepare('SELECT checked FROM verification_meta WHERE id = 1').first();
	const checked = meta?.checked ?? 0;
	await db
		.prepare('UPDATE verification_meta SET amount_mismatch=?, date_mismatch=?, rate_mismatch=?, not_found=?, multiple=?, ok=? WHERE id=1')
		.bind(c?.amt || 0, c?.dt || 0, c?.rt || 0, c?.nf || 0, c?.mu || 0, Math.max(0, checked - (c?.total || 0)))
		.run();
}

/** Set verification run status ('running'|'ok'|'error') without touching counts. */
async function setVerifyStatus(db, status, message) {
	await db
		.prepare(
			`INSERT INTO verification_meta (id, status, message) VALUES (1, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET status = excluded.status,
			   message = COALESCE(excluded.message, verification_meta.message)`
		)
		.bind(status, message ?? null)
		.run();
}

// ---- HubSpot fetch helpers --------------------------------------------------

async function fetchOwners(env) {
	const map = {};
	let after;
	do {
		const url = new URL(`${HS}/crm/v3/owners/`);
		url.searchParams.set('limit', '500');
		if (after) url.searchParams.set('after', after);
		const data = await hsGet(env, url.toString());
		for (const o of data.results || []) {
			const name = [o.firstName, o.lastName].filter(Boolean).join(' ').trim();
			map[o.id] = { email: o.email || null, name: name || o.email || null };
		}
		after = data.paging?.next?.after;
	} while (after);
	return map;
}

async function fetchDealsForYear(env, year) {
	// HubSpot Search returns at most 10,000 results per query (pagination past
	// `after=10000` errors). A single year can exceed that, so we chunk by
	// month — each month stays well under the cap.
	//
	// `closedate` is a HubSpot *datetime* property; the Search API wants its
	// filter values as epoch milliseconds (UTC), not YYYY-MM-DD strings.
	const results = [];
	for (let month = 0; month < 12; month++) {
		// month 12 rolls to next Jan
		results.push(...(await fetchDealsClosedBetween(env, Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1))));
	}
	return results;
}

/**
 * Closed-Won + auto_imported deals with closedate in [gteMs, ltMs) (epoch ms;
 * ltMs null = open-ended). Keep the window under HubSpot Search's 10k cap.
 */
async function fetchDealsClosedBetween(env, gteMs, ltMs) {
	const results = [];
	let after;
	do {
		const body = {
			filterGroups: [
				{
					filters: [
						{ propertyName: 'hs_is_closed_won', operator: 'EQ', value: 'true' },
						{ propertyName: 'auto_imported', operator: 'EQ', value: 'true' },
						{ propertyName: 'closedate', operator: 'GTE', value: String(gteMs) },
						...(ltMs != null ? [{ propertyName: 'closedate', operator: 'LT', value: String(ltMs) }] : []),
					],
				},
			],
			properties: DEAL_PROPS,
			sorts: [{ propertyName: 'closedate', direction: 'ASCENDING' }],
			limit: 100,
			...(after ? { after } : {}),
		};
		const data = await hsPost(env, `${HS}/crm/v3/objects/deals/search`, body);
		results.push(...(data.results || []));
		after = data.paging?.next?.after;
	} while (after);
	return results;
}

async function fetchModifiedDeals(env, sinceMs) {
	// `hs_lastmodifieddate` is a datetime property → filter value in epoch millis.
	const results = [];
	let after;
	do {
		const body = {
			filterGroups: [
				{
					filters: [
						{ propertyName: 'hs_is_closed_won', operator: 'EQ', value: 'true' },
						{ propertyName: 'auto_imported', operator: 'EQ', value: 'true' },
						{ propertyName: 'hs_lastmodifieddate', operator: 'GTE', value: String(sinceMs) },
					],
				},
			],
			properties: DEAL_PROPS,
			sorts: [{ propertyName: 'hs_lastmodifieddate', direction: 'ASCENDING' }],
			limit: 100,
			...(after ? { after } : {}),
		};
		const data = await hsPost(env, `${HS}/crm/v3/objects/deals/search`, body);
		results.push(...(data.results || []));
		after = data.paging?.next?.after;
	} while (after);
	return results;
}

async function fetchDealCompanyAssociations(env, dealIds) {
	const out = {};
	for (const chunk of chunks(dealIds, 100)) {
		const body = { inputs: chunk.map((id) => ({ id })) };
		const data = await hsPost(env, `${HS}/crm/v4/associations/deals/companies/batch/read`, body);
		for (const r of data.results || []) {
			const from = r.from?.id;
			const to = r.to?.[0]?.toObjectId ?? r.to?.[0]?.id ?? null;
			if (from) out[from] = to ? String(to) : null;
		}
	}
	return out;
}

async function fetchCompanies(env, companyIds) {
	const out = {};
	for (const chunk of chunks(companyIds, 100)) {
		const body = { inputs: chunk.map((id) => ({ id })), properties: COMPANY_PROPS };
		const data = await hsPost(env, `${HS}/crm/v3/objects/companies/batch/read`, body);
		for (const c of data.results || []) {
			out[c.id] = c.properties || {};
		}
	}
	return out;
}

async function hsGet(env, url) {
	return hsRequest(env, url, { method: 'GET' });
}

async function hsPost(env, url, body) {
	return hsRequest(env, url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

async function hsPatch(env, url, body) {
	return hsRequest(env, url, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

async function hsRequest(env, url, init, attempt = 0) {
	const res = await fetch(url, {
		...init,
		headers: {
			Authorization: `Bearer ${env.HUBSPOT_TOKEN}`,
			Accept: 'application/json',
			...(init.headers || {}),
		},
	});
	if (res.status === 429 && attempt < 5) {
		const wait = parseInt(res.headers.get('Retry-After') || '2', 10) * 1000 || 2000;
		await sleep(wait);
		return hsRequest(env, url, init, attempt + 1);
	}
	if (!res.ok) {
		const text = await res.text().catch(() => '');
		throw new Error(`HubSpot ${res.status} ${init.method} ${url}: ${text.slice(0, 300)}`);
	}
	return res.json();
}

// ---- D1 write ---------------------------------------------------------------

const ROW_COLS = [
	'deal_id', 'deal_name', 'close_date', 'amount_dkk', 'amount_raw', 'currency',
	'pipeline', 'dealstage', 'company_id', 'company_name', 'company_rackbeat_id', 'owner_email', 'owner_name',
	'country', 'market', 'customer_group', 'customer_level', 'last_contacted', 'rackbeat_id', 'updated_at',
];

const FORECAST_COLS = [...ROW_COLS, 'forecast_start_date', 'forecast_end_date'];

/** Fetch + replace all forecast-stage deals into forecast_deals (small set). */
async function syncForecastDeals(env) {
	const deals = [];
	let after;
	do {
		const body = {
			filterGroups: [{ filters: [{ propertyName: 'dealstage', operator: 'IN', values: FORECAST_STAGES }] }],
			properties: DEAL_PROPS,
			sorts: [{ propertyName: 'hs_lastmodifieddate', direction: 'DESCENDING' }],
			limit: 100,
			...(after ? { after } : {}),
		};
		const data = await hsPost(env, `${HS}/crm/v3/objects/deals/search`, body);
		deals.push(...(data.results || []));
		after = data.paging?.next?.after;
	} while (after);

	const { rows } = await enrichDeals(env, deals);
	await env.DB.prepare('DELETE FROM forecast_deals').run();
	const ph = `(${FORECAST_COLS.map(() => '?').join(',')})`;
	const sql = `INSERT OR REPLACE INTO forecast_deals (${FORECAST_COLS.join(',')}) VALUES ${ph}`;
	for (const batch of chunks(rows, 50)) {
		await env.DB.batch(batch.map((r) => env.DB.prepare(sql).bind(...FORECAST_COLS.map((c) => r[c] ?? null))));
	}
	return { forecast_deals: rows.length };
}

// Columns accepted by the bulk line-item import (pre-computed rows).
const LINE_ITEM_COLS = [
	'line_item_id', 'deal_id', 'deal_kind', 'company_id', 'close_date', 'sku', 'sku_prefix',
	'name', 'unit_price', 'discount', 'net_price', 'amount_dkk', 'currency', 'quantity',
	'publisher', 'series_id', 'quantity_log_create', 'quantity_log_start',
];

/** Bulk-insert pre-computed line-item rows (used by the one-time CSV importer). */
async function importLineItems(env, rows) {
	const ph = `(${LINE_ITEM_COLS.map(() => '?').join(',')})`;
	const sql = `INSERT OR REPLACE INTO deal_line_items (${LINE_ITEM_COLS.join(',')}) VALUES ${ph}`;
	for (const batch of chunks(rows, 50)) {
		await env.DB.batch(batch.map((r) => env.DB.prepare(sql).bind(...LINE_ITEM_COLS.map((c) => r[c] ?? null))));
	}
	return rows.length;
}

// ── Incremental line-item sync ───────────────────────────────────────────────

/**
 * Mapping tables for resolving new lines → { prefixMap, overrideMap, seriesMap }.
 * seriesMap[sku] = { series_id, publisher }; series_id is applied to a line only
 * when that series' publisher matches the line's resolved publisher (same guard
 * as the portal's REAPPLY_SERIES). Without this the sync's INSERT OR REPLACE
 * would wipe series_id on every re-synced line (publisher is re-resolved here but
 * series_id was not), so series reports undercounted re-synced rows.
 */
async function resolvePublisherMaps(env) {
	const [pfx, ovr, ser] = await Promise.all([
		env.DB.prepare('SELECT prefix, publisher FROM publisher_prefix').all(),
		env.DB.prepare('SELECT sku, publisher FROM product_publisher_override').all(),
		env.DB.prepare('SELECT ps.sku AS sku, ps.series_id AS series_id, s.publisher AS publisher FROM product_series ps JOIN series s ON s.id = ps.series_id').all(),
	]);
	const prefixMap = {}; for (const r of pfx.results || []) prefixMap[r.prefix] = r.publisher;
	const overrideMap = {}; for (const r of ovr.results || []) overrideMap[r.sku] = r.publisher;
	const seriesMap = {}; for (const r of ser.results || []) seriesMap[r.sku] = { series_id: r.series_id, publisher: r.publisher };
	return { prefixMap, overrideMap, seriesMap };
}

/** series_id for a line, guarded by the publisher match (null otherwise). */
function resolveSeriesId(maps, sku, publisher) {
	const sm = maps.seriesMap?.[sku];
	return sm && sm.publisher === publisher ? sm.series_id : null;
}

/** Fetch line items for a set of deals → { dealId: [{ id, p }] }. */
async function fetchDealLineItems(env, dealIds) {
	const dealToLine = {};
	const allLineIds = new Set();
	for (const chunk of chunks(dealIds, 100)) {
		const data = await hsPost(env, `${HS}/crm/v4/associations/deals/line_items/batch/read`, { inputs: chunk.map((id) => ({ id })) });
		for (const r of data.results || []) {
			const from = r.from?.id;
			if (!from) continue;
			const ids = (r.to || []).map((t) => String(t.toObjectId ?? t.id)).filter(Boolean);
			dealToLine[from] = ids;
			ids.forEach((i) => allLineIds.add(i));
		}
	}
	const props = {};
	for (const chunk of chunks([...allLineIds], 100)) {
		const data = await hsPost(env, `${HS}/crm/v3/objects/line_items/batch/read`, { inputs: chunk.map((id) => ({ id })), properties: LINE_ITEM_PROPS });
		for (const li of data.results || []) props[li.id] = li.properties || {};
	}
	const byDeal = {};
	for (const [dealId, ids] of Object.entries(dealToLine)) {
		byDeal[dealId] = ids.filter((i) => props[i]).map((i) => ({ id: i, p: props[i] }));
	}
	return byDeal;
}

/** Build one deal_line_items row from a HubSpot line item + its (mirror) deal row. */
function buildLineRow(li, deal, kind, maps) {
	const p = li.p;
	const sku = p.hs_sku || null;
	const pfx = skuPrefix(sku);
	const net = num(p.amount);
	const currency = p.hs_line_item_currency_code || deal.currency || null;
	let dkk = num(p.line_item_revenue_in_company_currency);
	if (dkk == null) {
		if (currency === 'DKK') dkk = net;
		else {
			const rate = deal.amount_raw && deal.amount_dkk != null ? deal.amount_dkk / deal.amount_raw : null;
			dkk = net != null && rate != null ? net * rate : null;
		}
	}
	// Intentional: unmapped → SKU prefix (not "Unknown"); null when no prefix.
	const publisher = maps.overrideMap[sku] ?? maps.prefixMap[pfx] ?? pfx ?? null;
	return {
		line_item_id: li.id, deal_id: String(deal.deal_id), deal_kind: kind,
		company_id: deal.company_id ?? null, close_date: deal.close_date ?? null,
		sku, sku_prefix: pfx, name: p.name || null,
		unit_price: num(p.price), discount: num(p.discount), net_price: net,
		amount_dkk: dkk, currency, quantity: num(p.quantity),
		publisher, series_id: resolveSeriesId(maps, sku, publisher),
		quantity_log_create: num(p.quantity_log_create), quantity_log_start: num(p.quantity_log_start),
	};
}

/**
 * Credit-note line source. In HubSpot a credit-note deal only has a placeholder
 * line (sku='CN', qty 1, 0 kr) — the real returned SKUs live on the Rackbeat
 * credit note (rackbeat_id = `CN-<number>`). Rackbeat already stores the lines
 * with NEGATIVE quantity + total, so we use them as-is. Returns null when no
 * matching credit note is found (leave the deal untouched); throws on API error
 * (caller skips the deal so a transient failure never wipes good lines).
 */
async function fetchCreditNoteLines(env, rackbeatId) {
	const invNo = String(rackbeatId).replace(/^CN-/, '');
	if (!invNo) return null;
	const body = await rbGet(env, `/customer-invoices?limit=100&search=${encodeURIComponent(invNo)}`);
	const inv = (body?.customer_invoices || []).find((i) => String(i.number) === invNo && i.is_creditnote);
	if (!inv) return null;
	const lines = (inv.lines || []).filter((l) => l.child_type === 'product' && (l.child_id || l.item?.number));
	return { currency: inv.currency || null, rate: inv.currency_rate ?? null, lines };
}

/** Build a deal_line_items row from a Rackbeat credit-note line (already negative). */
function buildCreditNoteRow(line, cn, deal, maps) {
	const sku = line.child_id || line.item?.number || null;
	const pfx = skuPrefix(sku);
	const net = num(line.line_total); // line total in invoice currency, already negative
	const currency = cn.currency || deal.currency || null;
	let dkk = null;
	if (net != null) dkk = cn.rate != null ? net * cn.rate : (currency === 'DKK' ? net : null);
	const publisher = maps.overrideMap[sku] ?? maps.prefixMap[pfx] ?? pfx ?? null;
	return {
		line_item_id: `rb-${line.id}`, deal_id: String(deal.deal_id), deal_kind: 'closed',
		company_id: deal.company_id ?? null, close_date: deal.close_date ?? null,
		sku, sku_prefix: pfx, name: line.name || line.item?.name || null,
		unit_price: num(line.line_price), discount: num(line.discount_percentage), net_price: net,
		amount_dkk: dkk, currency, quantity: num(line.quantity),
		publisher, series_id: resolveSeriesId(maps, sku, publisher),
		quantity_log_create: null, quantity_log_start: null,
	};
}

/** Replace line items for the given deal rows: delete existing, insert current. */
async function refreshLineItemsForDeals(env, dealRows, kind, maps) {
	if (!dealRows.length) return { deals: 0, lines: 0 };
	const dealById = {};
	for (const d of dealRows) dealById[String(d.deal_id)] = d;
	const allIds = Object.keys(dealById);

	// Credit-note deals (closed only) take their real lines from Rackbeat, not the
	// HubSpot placeholder. Everything else uses the normal HubSpot line items.
	const cnIds = kind === 'closed'
		? allIds.filter((id) => String(dealById[id].rackbeat_id || '').startsWith('CN-'))
		: [];
	const cnSet = new Set(cnIds);
	const normalIds = allIds.filter((id) => !cnSet.has(id));

	const rows = [];
	const replaceIds = []; // only deals we successfully (re)built get their lines replaced

	if (normalIds.length) {
		const byDeal = await fetchDealLineItems(env, normalIds);
		for (const id of normalIds) {
			replaceIds.push(id);
			for (const li of byDeal[id] || []) rows.push(buildLineRow(li, dealById[id], kind, maps));
		}
	}

	let cnResolved = 0, cnErrors = 0;
	for (const id of cnIds) {
		const deal = dealById[id];
		try {
			const cn = await fetchCreditNoteLines(env, deal.rackbeat_id);
			if (!cn) continue; // not found → leave the deal's existing lines as-is
			replaceIds.push(id);
			cnResolved++;
			for (const line of cn.lines) rows.push(buildCreditNoteRow(line, cn, deal, maps));
		} catch {
			cnErrors++; // transient Rackbeat error → skip; retried next run (don't wipe good lines)
		}
	}

	for (const chunk of chunks(replaceIds, 50)) {
		await env.DB.prepare(`DELETE FROM deal_line_items WHERE deal_id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).run();
	}
	await importLineItems(env, rows);
	return { deals: replaceIds.length, lines: rows.length, cn_resolved: cnResolved, cn_errors: cnErrors };
}

/** Deals whose line items changed since the watermark (line-only edits). */
async function fetchDealsWithChangedLineItems(env, sinceMs) {
	const lineIds = [];
	let after;
	do {
		const body = {
			filterGroups: [{ filters: [{ propertyName: 'hs_lastmodifieddate', operator: 'GTE', value: String(sinceMs) }] }],
			properties: ['hs_sku'], limit: 100, ...(after ? { after } : {}),
		};
		const data = await hsPost(env, `${HS}/crm/v3/objects/line_items/search`, body);
		lineIds.push(...(data.results || []).map((l) => l.id));
		after = data.paging?.next?.after;
	} while (after);
	if (!lineIds.length) return [];
	const dealIds = new Set();
	for (const chunk of chunks(lineIds, 100)) {
		const data = await hsPost(env, `${HS}/crm/v4/associations/line_items/deals/batch/read`, { inputs: chunk.map((id) => ({ id })) });
		for (const r of data.results || []) for (const t of r.to || []) dealIds.add(String(t.toObjectId ?? t.id));
	}
	return [...dealIds];
}

/** Load mirror deal rows (context for building line items) for a set of ids. */
async function loadDealRows(env, table, ids) {
	// sales_deals carries rackbeat_id (needed to detect CN- credit notes); forecast_deals doesn't.
	const cols = table === 'sales_deals'
		? 'deal_id, company_id, close_date, amount_raw, amount_dkk, currency, rackbeat_id'
		: 'deal_id, company_id, close_date, amount_raw, amount_dkk, currency';
	const out = [];
	for (const chunk of chunks(ids, 100)) {
		const r = await env.DB
			.prepare(`SELECT ${cols} FROM ${table} WHERE deal_id IN (${chunk.map(() => '?').join(',')})`)
			.bind(...chunk).all();
		out.push(...(r.results || []));
	}
	return out;
}

/**
 * Incremental line-item refresh: closed deals modified since the watermark (or a
 * supplied id list) + deals whose line items changed, plus ALL forecast deals
 * (small; keeps quantity-logs current). Replaces those deals' lines wholesale,
 * so new/edited/deleted lines all land.
 */
async function syncLineItems(env, sinceIso, modifiedClosedIds = null) {
	const maps = await resolvePublisherMaps(env);
	const base = sinceIso ? Date.parse(sinceIso) : Date.now() - 2 * 86400000;
	const sinceMs = (Number.isFinite(base) ? base : Date.now() - 2 * 86400000) - 2 * 3600 * 1000;

	const closedIds = modifiedClosedIds ?? (await fetchModifiedDeals(env, sinceMs)).map((d) => d.id);
	const lineChanged = await fetchDealsWithChangedLineItems(env, sinceMs);
	const candidates = [...new Set([...closedIds, ...lineChanged].map(String))];
	const closedRows = candidates.length ? await loadDealRows(env, 'sales_deals', candidates) : [];
	const closed = await refreshLineItemsForDeals(env, closedRows, 'closed', maps);

	const fcRows = (await env.DB.prepare('SELECT deal_id, company_id, close_date, amount_raw, amount_dkk, currency FROM forecast_deals').all()).results || [];
	const forecast = await refreshLineItemsForDeals(env, fcRows, 'forecast', maps);

	return { closed_deals: closed.deals, closed_lines: closed.lines, forecast_deals: forecast.deals, forecast_lines: forecast.lines };
}

/** INSERT OR REPLACE rows by deal_id (no deletes). Used by both paths. */
async function insertRows(db, rows) {
	const placeholders = `(${ROW_COLS.map(() => '?').join(',')})`;
	const insertSql = `INSERT OR REPLACE INTO sales_deals (${ROW_COLS.join(',')}) VALUES ${placeholders}`;
	for (const batch of chunks(rows, 50)) {
		const stmts = batch.map((r) => db.prepare(insertSql).bind(...ROW_COLS.map((c) => r[c] ?? null)));
		await db.batch(stmts);
	}
}

async function writeRows(db, rows, { onlyYear, sinceYear, sinceDate }) {
	// Refresh the window we just re-fetched (a single year, everything from
	// `sinceYear` onward, or the whole table). UPSERT FIRST, then prune only the
	// stale rows — so a mid-write failure can never empty the window. The old
	// delete-then-insert meant a transient D1 error after the DELETE wiped recent
	// data until the next good run.
	//
	// Guard: if the fetch came back empty (HubSpot hiccup), do NOT prune — an
	// empty result must never be allowed to blow away the window.
	if (!rows.length) return;

	await insertRows(db, rows);

	const keep = new Set(rows.map((r) => r.deal_id));
	let existing;
	if (onlyYear) {
		existing = await db
			.prepare('SELECT deal_id FROM sales_deals WHERE close_date >= ? AND close_date < ?')
			.bind(`${onlyYear}-01-01`, `${onlyYear + 1}-01-01`)
			.all();
	} else if (sinceDate) {
		existing = await db.prepare('SELECT deal_id FROM sales_deals WHERE close_date >= ?').bind(sinceDate).all();
	} else if (sinceYear) {
		existing = await db.prepare('SELECT deal_id FROM sales_deals WHERE close_date >= ?').bind(`${sinceYear}-01-01`).all();
	} else {
		existing = await db.prepare('SELECT deal_id FROM sales_deals').all();
	}
	const stale = (existing.results || []).map((r) => r.deal_id).filter((id) => !keep.has(id));
	for (const batch of chunks(stale, 100)) {
		await db.prepare(`DELETE FROM sales_deals WHERE deal_id IN (${batch.map(() => '?').join(',')})`).bind(...batch).run();
	}
}

async function getMeta(db) {
	return db.prepare('SELECT * FROM sales_sync_meta WHERE id = 1').first().catch(() => null);
}

async function setMeta(db, fields) {
	const current = await db.prepare('SELECT * FROM sales_sync_meta WHERE id = 1').first().catch(() => null);
	const merged = {
		last_run: fields.last_run ?? current?.last_run ?? null,
		status: fields.status ?? current?.status ?? null,
		deal_count: fields.deal_count ?? current?.deal_count ?? null,
		message: fields.message ?? current?.message ?? null,
	};
	await db
		.prepare(
			`INSERT INTO sales_sync_meta (id, last_run, status, deal_count, message)
			 VALUES (1, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET last_run=excluded.last_run, status=excluded.status,
			   deal_count=excluded.deal_count, message=excluded.message`
		)
		.bind(merged.last_run, merged.status, merged.deal_count, merged.message)
		.run();
}

// ---- utils ------------------------------------------------------------------

function marketFromCountry(country) {
	const c = (country || '').trim().toLowerCase();
	if (c === 'denmark' || c === 'danmark') return 'Denmark';
	if (c === 'sweden' || c === 'sverige') return 'Sweden';
	if (c === 'norway' || c === 'norge') return 'Norway';
	return 'International';
}

function num(v) {
	if (v == null || v === '') return null;
	const n = parseFloat(v);
	return Number.isFinite(n) ? n : null;
}

function chunks(arr, size) {
	const out = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function json(obj, status = 200) {
	return new Response(JSON.stringify(obj, null, 2), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

// ══ Rest Check ═══════════════════════════════════════════════════════════════
// On a new Rackbeat order: does this customer have HubSpot deals in the "[0] Rest"
// lane whose SKUs are now back in stock? If so, email support an overview.

const REST_PIPELINE_LABEL = 'Sales Pipeline';
const REST_STAGE_LABEL = '[0] Rest';
let _restStageCache = null;

/** Resolve the "[0] Rest" stage id by label (cached for the worker's lifetime). */
async function resolveRestStage(env) {
	if (_restStageCache) return _restStageCache;
	const data = await hsGet(env, `${HS}/crm/v3/pipelines/deals`);
	for (const p of data?.results || []) {
		if (p.label !== REST_PIPELINE_LABEL) continue;
		for (const s of p.stages || []) {
			if (s.label === REST_STAGE_LABEL) { _restStageCache = { pipelineId: p.id, stageId: s.id }; return _restStageCache; }
		}
	}
	throw new Error(`Rest stage "${REST_STAGE_LABEL}" not found in pipeline "${REST_PIPELINE_LABEL}"`);
}

function rbOrderUrl(env, number) {
	const t = env.RACKBEAT_ORDER_URL || 'https://app.rackbeat.com/sales/orders/{number}';
	return number ? t.replace('{number}', encodeURIComponent(number)) : null;
}
function hsDealUrl(env, dealId) {
	const pid = env.HUBSPOT_PORTAL_ID || '145052209';
	return dealId ? `https://app-eu1.hubspot.com/contacts/${pid}/record/0-3/${dealId}/` : null;
}

/** Rackbeat order → { orderNumber, customerNumber, customerName }. */
async function fetchRackbeatOrderCustomer(env, orderNumber) {
	const body = await rbGet(env, `/orders/${encodeURIComponent(orderNumber)}`);
	const o = body?.order ?? body;
	if (!o) return null;
	const cust = o.customer ?? {};
	return {
		orderNumber: o.number != null ? String(o.number) : orderNumber,
		customerNumber: cust.number != null ? String(cust.number) : null,
		customerName: cust.name ?? null,
	};
}

/** Rackbeat product available_quantity for a SKU (null if not found). */
async function fetchRackbeatStock(env, sku) {
	const body = await rbGet(env, `/products/${encodeURIComponent(sku)}`);
	const item = body?.product ?? body?.item ?? body;
	const q = item?.available_quantity;
	return q == null ? null : Number(q);
}

/** HubSpot company whose `rackbeat_id` = customer number, or null. */
async function findCompanyByRackbeatId(env, rackbeatId) {
	const data = await hsPost(env, `${HS}/crm/v3/objects/companies/search`, {
		filterGroups: [{ filters: [{ propertyName: 'rackbeat_id', operator: 'EQ', value: String(rackbeatId) }] }],
		properties: ['name', 'rackbeat_id'], limit: 1,
	});
	return data?.results?.[0] ?? null;
}

/** A company's deals currently in the Rest stage → [{id,name}].
 *  Filters by company + stage via the search API (with paging) instead of
 *  reading the company's associations list: that endpoint caps at 500 rows and
 *  was not paginated, so customers with >500 total deals had their rest deals
 *  silently dropped and always reported "no rest orders". */
async function fetchCompanyRestDeals(env, companyId, stageId) {
	const deals = [];
	let after;
	do {
		const body = {
			filterGroups: [{ filters: [
				{ propertyName: 'associations.company', operator: 'EQ', value: String(companyId) },
				{ propertyName: 'dealstage', operator: 'EQ', value: String(stageId) },
			] }],
			properties: ['dealname'],
			limit: 100,
			...(after ? { after } : {}),
		};
		const data = await hsPost(env, `${HS}/crm/v3/objects/deals/search`, body);
		for (const d of data?.results || []) deals.push({ id: d.id, name: d.properties?.dealname ?? d.id });
		after = data?.paging?.next?.after ?? null;
	} while (after);
	return deals;
}

/** Line items on one deal → [{sku, product_name, quantity}]. */
async function fetchRestDealLineItems(env, dealId) {
	const assoc = await hsPost(env, `${HS}/crm/v4/associations/deals/line_items/batch/read`, { inputs: [{ id: dealId }] });
	const liIds = [];
	for (const r of assoc?.results || []) for (const to of r.to || []) liIds.push(String(to.toObjectId));
	if (!liIds.length) return [];
	const out = [];
	for (const chunk of chunks(liIds, 100)) {
		const data = await hsPost(env, `${HS}/crm/v3/objects/line_items/batch/read`, { inputs: chunk.map((id) => ({ id })), properties: ['hs_sku', 'name', 'quantity'] });
		for (const li of data?.results || []) out.push({ sku: li.properties?.hs_sku ?? null, product_name: li.properties?.name ?? null, quantity: Number(li.properties?.quantity ?? 0) });
	}
	return out;
}

async function getRestSettings(env) {
	const row = await env.DB.prepare('SELECT recipient_email, from_email, enabled FROM rest_check_settings WHERE id = ?').bind('default').first();
	return {
		recipient_email: row?.recipient_email || env.REST_CHECK_TO || null,
		from_email: row?.from_email || env.RESEND_FROM || null,
		enabled: row ? !!row.enabled : true,
	};
}

async function saveRestLog(env, rec) {
	await env.DB.prepare(
		`INSERT INTO rest_check_log (id, source, rb_order_number, rb_customer_number, customer_name, hs_company_id, matched, rest_deal_count, rest_deals, line_items, in_stock_count, email_sent, email_to, status, error)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
	).bind(rec.id, rec.source, rec.rb_order_number, rec.rb_customer_number, rec.customer_name, rec.hs_company_id, rec.matched, rec.rest_deal_count, rec.rest_deals, rec.line_items, rec.in_stock_count, rec.email_sent, rec.email_to, rec.status, rec.error).run();
}

async function sendRestEmail(env, settings, subject, html) {
	if (!env.RESEND_API_KEY) return false;
	const from = settings.from_email || env.RESEND_FROM;
	if (!from || !settings.recipient_email) return false;
	const res = await fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ from, to: [settings.recipient_email], subject, html }),
	});
	return res.ok;
}

function buildRestEmail(env, { order, customerName, lineItems }) {
	const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
	const rbUrl = rbOrderUrl(env, order.orderNumber);
	const rows = lineItems.map((li) => {
		const avail = Number(li.available_quantity ?? 0);
		const qty = Number(li.quantity ?? 0);
		const level = avail > 0 && avail >= qty ? 'full' : avail > 0 ? 'partial' : 'none';
		const bg = level === 'full' ? ' style="background:#E9F7EC"' : level === 'partial' ? ' style="background:#FDECD8"' : '';
		const col = level === 'full' ? '#1E7A34' : level === 'partial' ? '#C05621' : null;
		const stk = col ? `<b style="color:${col}">${esc(li.available_quantity)}</b>` : esc(li.available_quantity ?? 0);
		const deal = li.deal_url ? `<a href="${li.deal_url}">${esc(li.deal_name)}</a>` : esc(li.deal_name);
		return `<tr${bg}><td>${deal}</td><td>${esc(li.sku)}</td><td>${esc(li.product_name)}</td><td align="right">${esc(li.quantity)}</td><td align="right">${stk}</td></tr>`;
	}).join('');
	return `<div style="font-family:system-ui,Arial,sans-serif;max-width:760px;color:#18181B">
	<h2 style="margin:0 0 10px">Restordre-tjek</h2>
	<p style="margin:0 0 12px"><b>Kunde:</b> ${esc(customerName || order.customerNumber)}<br>
	<b>Ny Rackbeat-ordre:</b> ${rbUrl ? `<a href="${rbUrl}">${esc(order.orderNumber)}</a>` : esc(order.orderNumber)}</p>
	<table cellpadding="6" cellspacing="0" border="0" style="border-collapse:collapse;font-size:13px;width:100%;border:1px solid #ECD9A0">
		<thead><tr style="background:#FBF7EF;text-align:left"><th>Deal</th><th>SKU</th><th>Produkt</th><th align="right">Antal</th><th align="right">Lager</th></tr></thead>
		<tbody>${rows}</tbody>
	</table>
	<p style="color:#98876e;font-size:12px;margin-top:10px"><b style="color:#1E7A34">Grøn</b> = lager dækker hele restordren (lager &ge; antal) · <b style="color:#C05621">Orange</b> = delvist på lager (0 &lt; lager &lt; antal).</p>
</div>`;
}

/** Core: process one Rackbeat order (shared by webhook + manual run). */
async function processRackbeatOrder(env, orderNumber, { source = 'manual', sendEmail = true } = {}) {
	const rec = { id: crypto.randomUUID(), source, rb_order_number: String(orderNumber), rb_customer_number: null, customer_name: null, hs_company_id: null, matched: 0, rest_deal_count: 0, rest_deals: '[]', line_items: '[]', in_stock_count: 0, email_sent: 0, email_to: null, status: 'error', error: null };
	let lineItems = [];
	let order = null;
	try {
		order = await fetchRackbeatOrderCustomer(env, orderNumber);
		if (!order) throw new Error(`Rackbeat order ${orderNumber} not found`);
		rec.rb_order_number = order.orderNumber; rec.rb_customer_number = order.customerNumber; rec.customer_name = order.customerName;
		if (!order.customerNumber) throw new Error('Order has no customer number');

		const company = await findCompanyByRackbeatId(env, order.customerNumber);
		if (!company) {
			rec.status = 'no_match';
			await saveRestLog(env, rec);
			return restResult(env, rec, []);
		}
		rec.matched = 1; rec.hs_company_id = company.id;
		if (!rec.customer_name) rec.customer_name = company.properties?.name ?? null;

		const { stageId } = await resolveRestStage(env);
		const restDeals = await fetchCompanyRestDeals(env, company.id, stageId);
		rec.rest_deal_count = restDeals.length;
		rec.rest_deals = JSON.stringify(restDeals.map((d) => ({ id: d.id, name: d.name, url: hsDealUrl(env, d.id) })));
		if (!restDeals.length) {
			rec.status = 'no_rest';
			await saveRestLog(env, rec);
			return restResult(env, rec, []);
		}

		for (const d of restDeals) {
			const lis = await fetchRestDealLineItems(env, d.id);
			for (const li of lis) lineItems.push({ deal_name: d.name, deal_id: d.id, deal_url: hsDealUrl(env, d.id), ...li });
		}
		const stockCache = {};
		for (const li of lineItems) {
			if (li.sku && !(li.sku in stockCache)) stockCache[li.sku] = await fetchRackbeatStock(env, li.sku);
			li.available_quantity = li.sku ? (stockCache[li.sku] ?? 0) : 0;
		}
		rec.in_stock_count = lineItems.filter((li) => li.available_quantity > 0).length;
		rec.line_items = JSON.stringify(lineItems);
		rec.status = 'ok';

		const settings = await getRestSettings(env);
		if (sendEmail && settings.recipient_email) {
			const subject = `Restordre-tjek: ${rec.customer_name ?? order.customerNumber} (ordre ${rec.rb_order_number})`;
			const html = buildRestEmail(env, { order, customerName: rec.customer_name, restDeals, lineItems });
			const ok = await sendRestEmail(env, settings, subject, html);
			rec.email_sent = ok ? 1 : 0; rec.email_to = ok ? settings.recipient_email : null;
		}
		await saveRestLog(env, rec);
		return restResult(env, rec, lineItems);
	} catch (e) {
		rec.status = 'error'; rec.error = String(e?.message ?? e);
		try { await saveRestLog(env, rec); } catch { /* ignore log failure */ }
		return restResult(env, rec, lineItems);
	}
}

function restResult(env, rec, lineItems) {
	return {
		id: rec.id,
		status: rec.status,
		error: rec.error,
		source: rec.source,
		rb_order_number: rec.rb_order_number,
		rb_order_url: rbOrderUrl(env, rec.rb_order_number),
		rb_customer_number: rec.rb_customer_number,
		customer_name: rec.customer_name,
		matched: !!rec.matched,
		rest_deals: JSON.parse(rec.rest_deals || '[]'),
		line_items: lineItems,
		in_stock_count: rec.in_stock_count,
		email_sent: !!rec.email_sent,
		email_to: rec.email_to,
	};
}

function extractOrderNumber(payload) {
	const d = payload?.data ?? payload ?? {};
	const v = d.number ?? d.order_number ?? d.key ?? payload?.key ?? '';
	return String(v).trim() || null;
}

async function handleRestWebhook(request, env, ctx) {
	// Accept either a secret key in the URL (?key=…, Zapier-style — no Rackbeat
	// token needed) OR Rackbeat's Rackbeat-Webhook-Token header if present.
	const url = new URL(request.url);
	const keyOk = env.REST_WEBHOOK_KEY && url.searchParams.get('key') === env.REST_WEBHOOK_KEY;
	const tokenOk = env.RACKBEAT_WEBHOOK_TOKEN && (request.headers.get('Rackbeat-Webhook-Token') || '') === env.RACKBEAT_WEBHOOK_TOKEN;
	if (!keyOk && !tokenOk) {
		return json({ error: 'Unauthorized' }, 401);
	}
	let payload; try { payload = await request.json(); } catch { payload = {}; }
	if (payload?.event && payload.event !== 'order.created') return json({ ok: true, ignored: payload.event });
	const orderNumber = extractOrderNumber(payload);
	if (!orderNumber) return json({ ok: false, error: 'no order number in payload' });
	const settings = await getRestSettings(env);
	ctx.waitUntil(processRackbeatOrder(env, orderNumber, { source: 'webhook', sendEmail: settings.enabled }).catch(() => {}));
	return json({ ok: true });
}

// ══ Price Sync ═══════════════════════════════════════════════════════════════
// Correct a HubSpot deal's line-item prices to the customer's CUSTOM prices in
// Rackbeat. Only lines where the customer has a custom price are touched, and
// finished/imported deals (auto_imported=true + rackbeat_id) are skipped.

function psNum(x) {
	if (x == null || x === '') return null;
	if (typeof x === 'number') return x;
	const s = String(x).trim().replace(/\./g, '').replace(',', '.');
	const n = parseFloat(s);
	return Number.isFinite(n) ? n : null;
}

async function psFetchDeal(env, dealId) {
	return hsGet(env, `${HS}/crm/v3/objects/deals/${encodeURIComponent(dealId)}?properties=dealname,auto_imported,rackbeat_id,deal_currency_code`);
}

async function psDealCompany(env, dealId) {
	const assoc = await hsGet(env, `${HS}/crm/v4/objects/deals/${encodeURIComponent(dealId)}/associations/companies?limit=1`);
	const cid = (assoc?.results || []).map((r) => r.toObjectId ?? r.id).filter(Boolean)[0];
	if (!cid) return null;
	const data = await hsPost(env, `${HS}/crm/v3/objects/companies/batch/read`, { inputs: [{ id: String(cid) }], properties: ['name', 'rackbeat_id'] });
	const c = data?.results?.[0];
	return c ? { id: c.id, name: c.properties?.name ?? null, rackbeat_id: c.properties?.rackbeat_id ?? null } : null;
}

/** Full customer price list → { sku: { sales_price, regular_price, is_custom } }. */
async function psCustomerPriceMap(env, customerRef) {
	const map = {};
	let page = 1, pages = 1;
	do {
		const body = await rbGet(env, `/customers/${encodeURIComponent(customerRef)}/lineables?limit=1000&page=${page}`);
		if (!body) break;
		pages = body.pages || 1;
		for (const it of body.items || []) {
			if (it.number != null) map[String(it.number)] = { sales_price: psNum(it.sales_price), regular_price: psNum(it.regular_sales_price), is_custom: !!it.is_custom_sales_price };
		}
		page++;
	} while (page <= pages);
	return map;
}

async function psDealLineItems(env, dealId) {
	const assoc = await hsPost(env, `${HS}/crm/v4/associations/deals/line_items/batch/read`, { inputs: [{ id: String(dealId) }] });
	const ids = [];
	for (const r of assoc?.results || []) for (const to of r.to || []) ids.push(String(to.toObjectId));
	const out = [];
	for (const chunk of chunks(ids, 100)) {
		const data = await hsPost(env, `${HS}/crm/v3/objects/line_items/batch/read`, { inputs: chunk.map((id) => ({ id })), properties: ['hs_sku', 'name', 'quantity', 'price'] });
		for (const li of data?.results || []) out.push({ id: li.id, sku: li.properties?.hs_sku ?? null, name: li.properties?.name ?? null, quantity: psNum(li.properties?.quantity), price: psNum(li.properties?.price) });
	}
	return out;
}

async function psPatchPrice(env, lineItemId, price) {
	await hsPatch(env, `${HS}/crm/v3/objects/line_items/${lineItemId}`, { properties: { price: String(price) } });
}

async function saveDealPriceLog(env, rec) {
	await env.DB.prepare(
		`INSERT INTO price_sync_log (id, user_email, deal_id, deal_name, company_name, customer_ref, currency, applied, status, changed_count, lines, error)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
	).bind(rec.id, rec.user_email, rec.deal_id, rec.deal_name, rec.company_name, rec.customer_ref, rec.currency, rec.applied, rec.status, rec.changed_count, rec.lines, rec.error).run();
}

function psResult(rec, lines) {
	return {
		id: rec.id, status: rec.status, error: rec.error,
		deal_id: rec.deal_id, deal_name: rec.deal_name,
		company_name: rec.company_name, customer_ref: rec.customer_ref, currency: rec.currency,
		applied: !!rec.applied, changed_count: rec.changed_count,
		lines: lines.map(({ line_item_id, ...rest }) => rest),
	};
}

async function processDealPricing(env, dealId, { apply = false, userEmail = null } = {}) {
	const rec = { id: crypto.randomUUID(), user_email: userEmail, deal_id: String(dealId), deal_name: null, company_name: null, customer_ref: null, currency: null, applied: apply ? 1 : 0, status: 'error', changed_count: 0, lines: '[]', error: null };
	let lines = [];
	try {
		const deal = await psFetchDeal(env, dealId);
		if (!deal || !deal.id) throw new Error(`Deal ${dealId} not found`);
		const p = deal.properties || {};
		rec.deal_name = p.dealname ?? null;
		rec.currency = p.deal_currency_code ?? null;

		if (String(p.auto_imported) === 'true' && p.rackbeat_id) {
			rec.status = 'skipped_imported'; rec.applied = 0;
			await saveDealPriceLog(env, rec);
			return psResult(rec, []);
		}

		const company = await psDealCompany(env, dealId);
		rec.company_name = company?.name ?? null;
		rec.customer_ref = company?.rackbeat_id ?? null;
		if (!company || !company.rackbeat_id) {
			rec.status = 'no_customer'; rec.applied = 0;
			await saveDealPriceLog(env, rec);
			return psResult(rec, []);
		}

		const priceMap = await psCustomerPriceMap(env, company.rackbeat_id);
		const lineItems = await psDealLineItems(env, dealId);

		for (const li of lineItems) {
			const cp = li.sku ? priceMap[li.sku] : null;
			let action;
			if (!cp) action = 'no_price';
			else if (!cp.is_custom) action = 'no_custom';
			else if (li.price != null && cp.sales_price != null && Math.abs(li.price - cp.sales_price) < 0.005) action = 'match';
			else action = 'update';
			lines.push({ line_item_id: li.id, sku: li.sku, name: li.name, quantity: li.quantity, current_price: li.price, customer_price: cp ? cp.sales_price : null, is_custom: cp ? cp.is_custom : false, action });
		}

		const toChange = lines.filter((l) => l.action === 'update' && l.customer_price != null && l.line_item_id);
		if (apply) {
			for (const l of toChange) { await psPatchPrice(env, l.line_item_id, l.customer_price); l.action = 'updated'; }
		}
		rec.changed_count = toChange.length;
		rec.status = 'ok';
		rec.lines = JSON.stringify(lines.map(({ line_item_id, ...rest }) => rest));
		await saveDealPriceLog(env, rec);
		return psResult(rec, lines);
	} catch (e) {
		rec.status = 'error'; rec.error = String(e?.message ?? e);
		try { await saveDealPriceLog(env, rec); } catch { /* ignore */ }
		return psResult(rec, lines);
	}
}

// ── Rackbeat → Sales Sheets (stock + Rackbeat-owned data fields) ────────────
// Rackbeat is master. Runs hourly (and via ?stock=1, add &dry=1 to preview):
//  1. Product list (fields=…, 1000/page ≈ 12 calls for the whole catalogue):
//     stock → sales_sheets.rb_* (only changed rows, updated_at untouched — the
//     webshop feed reads it as "content changed"); EAN / weight / height /
//     width / depth → data_fields (read-only on the sheet); product name →
//     translations.product_name, the same value in every language that has one
//     (and the primary language). The name is Rackbeat-owned, not editable;
//     is_barred → sales_sheets.rb_barred (a flip bumps updated_at).
//  2. Game fields (age / time / players / pieces) live in Rackbeat custom fields,
//     one call per product, so each run refreshes the next FIELD_CHUNK sheets
//     (cursor in rb_sync_meta id=2 on the prod DB) → every sheet ≈ once a day.
// data_fields changes DO bump updated_at (real content change for the shop).
// Same rules as the sheet's manual Refresh: an empty Rackbeat value never
// blanks a sheet value. Game values use the sheet editor's canonical format and
// are compared by their digits, so "2+" vs "2" or "30-60'" spacing never churns.
// Both app DBs: DB = prod portal-db, DEV_DB = portal-db-dev.

const RB_LIST_FIELDS = 'number,name,is_barred,available_quantity,stock_quantity,in_order_quantity,purchased_quantity,barcode,physical';
const FIELD_CHUNK = 200;
const STD_KEYS = ['ean', 'weight', 'height', 'width', 'depth'];
const GAME_KEYS = ['age', 'time', 'players', 'pieces'];

function numOrNull(v) {
	if (v == null || v === '') return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}
const skuKey = (s) => String(s ?? '').trim().toUpperCase();
const digitsOf = (v) => String(v ?? '').match(/\d+/g) || [];
/** Digits of a game value, with an equal-ends range collapsed ("1-1" ≡ "1"). */
const gameCanon = (v) => { const d = digitsOf(v); return (d.length === 2 && d[0] === d[1] ? [d[0]] : d).join('-'); };
function rangeStr(a, b) {
	const x = (a ?? '').toString().trim(), y = (b ?? '').toString().trim();
	if (!x) return y;
	if (!y || x === y) return x;
	return `${x}-${y}`;
}

/** Standard (list) fields → sheet data_fields values, same format as the manual Refresh. */
function stdValues(p) {
	const ph = p.physical ?? {};
	const su = ph.size_unit || 'cm';
	const wu = ph.weight_unit || 'g';
	const dim = (v, u) => (Number(v) ? `${v} ${u}` : '');
	return {
		ean: String(p.barcode ?? '').trim(),
		weight: dim(ph.weight, wu),
		height: dim(ph.height, su),
		width: dim(ph.width, su),
		depth: dim(ph.depth, su),
	};
}

/** Rackbeat custom field_values → game values in the sheet editor's format. */
function gameValues(fieldValues) {
	const by = {};
	let pieces = '';
	for (const fv of fieldValues ?? []) {
		const f = fv.field ?? {};
		let v = fv.value;
		if (f.type === 'dropdown' && Array.isArray(f.options) && f.options.length) {
			const m = f.options.find((o) => String(o.value) === String(v) || String(o.id) === String(v));
			if (m?.label) v = m.label;
		}
		v = v == null ? '' : String(v);
		if (f.slug) by[f.slug] = v;
		if (/pieces/i.test(f.name ?? '')) pieces = v;
	}
	const dur = digitsOf(by['duration']);
	const time = dur.length ? `${rangeStr(dur[0], dur[1])}'` : '';
	return {
		age: digitsOf(by['age-minimum'])[0] ?? '',
		time,
		players: rangeStr(digitsOf(by['player-count-minimum'])[0], digitsOf(by['player-count-maximum'])[0]),
		pieces: digitsOf(pieces)[0] ?? '',
	};
}

/** Merge Rackbeat values into a data_fields array → { next, changes } (changes empty = no write). */
function mergeFields(dataFieldsJson, values) {
	let arr;
	try { arr = JSON.parse(dataFieldsJson || '[]'); } catch { return { next: null, changes: [] }; }
	if (!Array.isArray(arr)) return { next: null, changes: [] };
	const changes = [];
	const next = arr.map((f) => ({ ...f }));
	for (const [key, val] of Object.entries(values)) {
		if (!val) continue; // Rackbeat empty → keep the sheet value
		const i = next.findIndex((f) => f?.key === key);
		const cur = i >= 0 ? String(next[i].value ?? '') : '';
		const same = GAME_KEYS.includes(key)
			? gameCanon(cur) === gameCanon(val)
			: cur.trim() === val;
		if (same) continue;
		changes.push({ key, from: cur, to: val });
		if (i >= 0) next[i] = { ...next[i], value: val };
		else next.push({ key, label: key, value: val });
	}
	return { next, changes };
}

async function rbListAll(env) {
	const list = new Map();
	let pages = 1;
	for (let page = 1; page <= pages && page <= 60; page++) {
		const body = await rbGet(env, `/products?limit=1000&page=${page}&fields=${RB_LIST_FIELDS}`);
		if (!body || !Array.isArray(body.products)) throw new Error(`Rackbeat product list page ${page} failed`);
		pages = Number(body.pages) || 1;
		for (const p of body.products) {
			const sku = skuKey(p.number);
			if (!sku) continue;
			list.set(sku, {
				stock: {
					available: numOrNull(p.available_quantity),
					stock: numOrNull(p.stock_quantity),
					in_order: numOrNull(p.in_order_quantity),
					purchased: numOrNull(p.purchased_quantity),
				},
				std: stdValues(p),
				name: String(p.name ?? '').trim(),
				barred: p.is_barred ? 1 : 0,
			});
		}
	}
	// Guard against a partial/empty answer wiping every sheet to NULL.
	if (list.size < 1000) throw new Error(`only ${list.size} Rackbeat products returned — not applied`);
	return list;
}

/** Custom fields for a set of SKUs (5 at a time) → Map sku → game values. Failed calls are skipped. */
async function rbGameFor(env, skus) {
	const out = new Map();
	for (let i = 0; i < skus.length; i += 5) {
		await Promise.all(skus.slice(i, i + 5).map(async (sku) => {
			const body = await rbGet(env, `/products/${encodeURIComponent(sku)}/fields`);
			if (body && Array.isArray(body.field_values)) out.set(sku, gameValues(body.field_values));
		}));
	}
	return out;
}

async function syncRackbeatStock(env, { dry = false, chunk = FIELD_CHUNK } = {}) {
	const started = new Date().toISOString();
	const dbs = [['prod', env.DB], ['dev', env.DEV_DB]].filter(([, db]) => db);
	try {
		if (!env.RACKBEAT_API_KEY) throw new Error('No RACKBEAT_API_KEY on worker');
		const list = await rbListAll(env);

		// Sheets of both DBs, read once.
		const sheets = {};
		for (const [name, db] of dbs) {
			sheets[name] = (await db.prepare(
				`SELECT id, sku, primary_language, data_fields, rb_barred, rb_available, rb_stock, rb_in_order, rb_purchased FROM sales_sheets WHERE trim(sku) != ''`
			).all()).results ?? [];
			// Current product names per sheet (every language).
			const names = new Map();
			for (const t of (await db.prepare(`SELECT sheet_id, value FROM translations WHERE key = 'product_name'`).all()).results ?? []) {
				if (!names.has(t.sheet_id)) names.set(t.sheet_id, []);
				names.get(t.sheet_id).push(String(t.value ?? '').trim());
			}
			for (const r of sheets[name]) r.names = names.get(r.id) ?? [];
		}

		// Next slice of SKUs (in Rackbeat, union of both DBs, sorted) for the game fields.
		const allSkus = [...new Set(Object.values(sheets).flat().map((r) => skuKey(r.sku)))].filter((s) => list.has(s)).sort();
		const cursorRow = await env.DB.prepare(`SELECT message FROM rb_sync_meta WHERE id = 2`).first().catch(() => null);
		const cursor = cursorRow?.message || '';
		let start = allSkus.findIndex((s) => s > cursor);
		if (start < 0) start = 0; // wrapped
		const n = Math.min(Math.max(Number(chunk) || 0, 0), allSkus.length);
		const slice = [];
		for (let k = 0; k < n; k++) slice.push(allSkus[(start + k) % allSkus.length]);
		const game = await rbGameFor(env, slice);

		const out = { products: list.size, game_checked: slice.length, game_ok: game.size };
		for (const [name, db] of dbs) {
			try {
				const { flipped, ...res } = await applyRackbeat(db, sheets[name], list, game, started, dry);
				out[name] = res;
				if (name === 'prod' && flipped?.length) out.shop_notify = await notifyShopsBarred(env, flipped);
			} catch (e) {
				out[name] = { error: e?.message ?? String(e) };
				if (!dry) await setRbMeta(db, 1, { last_run: started, status: 'error', message: out[name].error }).catch(() => {});
			}
		}
		if (!dry && slice.length) {
			await setRbMeta(env.DB, 2, { last_run: started, status: 'ok', message: slice[slice.length - 1], products: slice.length, matched: game.size }).catch(() => {});
		}
		if (dry) out.dry = true;
		return out;
	} catch (e) {
		const message = e?.message ?? String(e);
		if (!dry) for (const [, db] of dbs) await setRbMeta(db, 1, { last_run: started, status: 'error', message }).catch(() => {});
		return { error: message };
	}
}

async function applyRackbeat(db, rows, list, game, now, dry) {
	const same = (a, b) => (a == null ? null : Number(a)) === (b == null ? null : Number(b));
	const stmts = [];
	let matched = 0, stockChanged = 0, fieldsChanged = 0, namesChanged = 0, barredChanged = 0;
	const barredSkus = [];
	const nameSamples = [];
	const byKey = {};
	const samples = [];
	for (const r of rows) {
		const sku = skuKey(r.sku);
		const rb = list.get(sku) ?? null;
		if (rb) matched++;

		// Stock (updated_at untouched).
		const s = rb?.stock ?? { available: null, stock: null, in_order: null, purchased: null };
		if (!(same(r.rb_available, s.available) && same(r.rb_stock, s.stock) && same(r.rb_in_order, s.in_order) && same(r.rb_purchased, s.purchased))) {
			stockChanged++;
			stmts.push(db.prepare(
				`UPDATE sales_sheets SET rb_available = ?, rb_stock = ?, rb_in_order = ?, rb_purchased = ?, rb_changed_at = ? WHERE id = ?`
			).bind(s.available, s.stock, s.in_order, s.purchased, now, r.id));
		}

		// Barred flag (NULL = not in Rackbeat). Only a real flip (not barred ⇄
		// barred) bumps updated_at for the shop feed; first fill NULL→0 doesn't.
		const barred = rb ? rb.barred : null;
		if ((r.rb_barred ?? null) !== barred) {
			const flip = (r.rb_barred ? 1 : 0) !== (barred ? 1 : 0);
			if (flip) { barredChanged++; barredSkus.push(String(r.sku).trim()); }
			stmts.push(db.prepare(
				`UPDATE sales_sheets SET rb_barred = ?${flip ? ', updated_at = unixepoch()' : ''} WHERE id = ?`
			).bind(barred, r.id));
		}

		if (!rb) continue;

		// Product name (Rackbeat-owned, same in every language; bumps updated_at).
		// Empty in Rackbeat never blanks the sheet.
		if (rb.name && (!r.names.length || r.names.some((v) => v !== rb.name))) {
			namesChanged++;
			if (nameSamples.length < 25) nameSamples.push({ sku: r.sku, from: [...new Set(r.names)], to: rb.name });
			stmts.push(
				db.prepare(`UPDATE translations SET value = ? WHERE sheet_id = ? AND key = 'product_name'`).bind(rb.name, r.id),
				db.prepare(
					`INSERT INTO translations (id, sheet_id, language, key, value) VALUES (?, ?, ?, 'product_name', ?)
					 ON CONFLICT(sheet_id, language, key) DO NOTHING`
				).bind(crypto.randomUUID(), r.id, r.primary_language || 'en', rb.name),
				db.prepare(`UPDATE sales_sheets SET updated_at = unixepoch() WHERE id = ?`).bind(r.id),
			);
		}

		// Rackbeat-owned data fields (bumps updated_at).
		const values = { ...rb.std, ...(game.get(sku) ?? {}) };
		const { next, changes } = mergeFields(r.data_fields, values);
		if (!next || !changes.length) continue;
		fieldsChanged++;
		for (const c of changes) byKey[c.key] = (byKey[c.key] ?? 0) + 1;
		if (samples.length < 25) samples.push({ sku: r.sku, changes });
		stmts.push(db.prepare(`UPDATE sales_sheets SET data_fields = ?, updated_at = unixepoch() WHERE id = ?`).bind(JSON.stringify(next), r.id));
	}
	const res = { sheets: rows.length, matched, changed: stockChanged, fields_changed: fieldsChanged, fields_by_key: byKey, names_changed: namesChanged, barred_changed: barredChanged, barred_skus: barredSkus.slice(0, 50) };
	if (dry) return { ...res, samples, name_samples: nameSamples };
	for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
	await setRbMeta(db, 1, { last_run: now, status: 'ok', message: null, products: list.size, matched, changed: stockChanged });
	return { ...res, flipped: barredSkus };
}

// ── Tell the B2B shops about barred flips ───────────────────────────────────
// A product barred (or unbarred) in Rackbeat must vanish from (return to) the
// shops at once: they re-read these SKUs from the feed, whose `barred` they
// honour whatever the publishing. Same webhook as a sheet save in the app
// ({ type: 'products', skus }, src/lib/server/shopNotify.js); the shops queue
// it and fetch 50 per call. Only for the prod DB (the shops read the
// production Portal). Needs the SHOP_FEED_KEY secret on this worker.
// Shops: SHOP_WEBHOOK_URLS (comma-separated, wrangler.toml [vars]).
const SHOP_NOTIFY_CHUNK = 200;

async function notifyShopsBarred(env, skus) {
	const urls = String(env.SHOP_WEBHOOK_URLS ?? '').split(',').map((u) => u.trim()).filter((u) => /^https:\/\//.test(u));
	if (!skus.length || !env.SHOP_FEED_KEY || !urls.length) return { sent: 0, skipped: !skus.length ? null : 'no key or shop URLs' };
	const errors = [];
	for (let i = 0; i < skus.length; i += SHOP_NOTIFY_CHUNK) {
		const body = JSON.stringify({ type: 'products', skus: skus.slice(i, i + SHOP_NOTIFY_CHUNK) });
		await Promise.all(urls.map(async (url) => {
			try {
				const res = await fetch(url, {
					method: 'POST',
					headers: { Authorization: `Bearer ${env.SHOP_FEED_KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'spilbraet-portal/1.0' },
					body,
					signal: AbortSignal.timeout(8000)
				});
				if (!res.ok) errors.push(`${url}: ${res.status}`);
			} catch (e) {
				errors.push(`${url}: ${e?.message ?? e}`);
			}
		}));
	}
	if (errors.length) console.warn('shop notify (barred):', errors.join('; '));
	return { sent: skus.length, shops: urls.length, errors };
}

// ── Customers barred in Rackbeat → rb_barred_customers (prod DB only) ───────
// The mirror holds just the barred customer numbers; Stats joins them to
// sales_deals.company_rackbeat_id. Only the difference is written each run.
// Last run = rb_sync_meta id 3.
async function syncBarredCustomers(env, { dry = false } = {}) {
	const started = new Date().toISOString();
	try {
		if (!env.RACKBEAT_API_KEY) throw new Error('No RACKBEAT_API_KEY on worker');
		const barred = new Set();
		let total = 0, pages = 1;
		for (let page = 1; page <= pages && page <= 60; page++) {
			const body = await rbGet(env, `/customers?limit=1000&page=${page}&fields=number,is_barred`);
			if (!body || !Array.isArray(body.customers)) throw new Error(`Rackbeat customer list page ${page} failed`);
			pages = Number(body.pages) || 1;
			for (const c of body.customers) {
				const number = String(c.number ?? '').trim();
				if (!number) continue;
				total++;
				if (c.is_barred) barred.add(number);
			}
		}
		// Guard against a partial/empty answer un-barring everyone.
		if (total < 500) throw new Error(`only ${total} Rackbeat customers returned — not applied`);

		const have = new Set(((await env.DB.prepare('SELECT customer_number FROM rb_barred_customers').all()).results ?? []).map((r) => r.customer_number));
		const add = [...barred].filter((n) => !have.has(n));
		const remove = [...have].filter((n) => !barred.has(n));
		const out = { customers: total, barred: barred.size, added: add.length, removed: remove.length };
		if (dry) return { ...out, dry: true };
		const stmts = [
			...add.map((n) => env.DB.prepare('INSERT OR IGNORE INTO rb_barred_customers (customer_number) VALUES (?)').bind(n)),
			...remove.map((n) => env.DB.prepare('DELETE FROM rb_barred_customers WHERE customer_number = ?').bind(n)),
		];
		for (const part of chunks(stmts, 50)) await env.DB.batch(part);
		await setRbMeta(env.DB, 3, { last_run: started, status: 'ok', message: null, products: total, matched: barred.size, changed: add.length + remove.length }).catch(() => {});
		return out;
	} catch (e) {
		const message = e?.message ?? String(e);
		if (!dry) await setRbMeta(env.DB, 3, { last_run: started, status: 'error', message }).catch(() => {});
		return { error: message };
	}
}

async function setRbMeta(db, id, m) {
	await db.prepare(
		`INSERT INTO rb_sync_meta (id, last_run, status, message, products, matched, changed) VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET last_run = excluded.last_run, status = excluded.status, message = excluded.message,
		   products = COALESCE(excluded.products, products), matched = COALESCE(excluded.matched, matched), changed = COALESCE(excluded.changed, changed)`
	).bind(id, m.last_run, m.status, m.message ?? null, m.products ?? null, m.matched ?? null, m.changed ?? null).run();
}

// Pure helpers, exported for local dry-run checks.
export { stdValues, gameValues, mergeFields };

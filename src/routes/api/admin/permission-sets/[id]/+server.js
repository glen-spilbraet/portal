import { json, error } from '@sveltejs/kit';
import { verifySession } from '$lib/auth.js';
import { getAllowedUser, updatePermissionSet, deletePermissionSet } from '$lib/db.js';

async function requireAdmin(cookies, platform) {
	const token  = cookies.get('session');
	const secret = platform?.env?.APP_SECRET ?? 'dev-secret';
	const email  = await verifySession(token ?? '', secret);
	if (!email) error(401, 'Unauthorised');
	const db   = platform?.env?.DB;
	if (!db)   error(500, 'Database unavailable');
	const user = await getAllowedUser(db, email);
	if (!user || user.role !== 'admin') error(403, 'Admins only');
	return { db };
}

export async function PUT({ params, request, cookies, platform }) {
	const { db } = await requireAdmin(cookies, platform);
	const body   = await request.json();
	const patch  = {};

	if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim();
	if (typeof body.access_sheets      === 'boolean') patch.access_sheets      = body.access_sheets      ? 1 : 0;
	if (typeof body.access_sheets_edit === 'boolean') patch.access_sheets_edit = body.access_sheets_edit ? 1 : 0;
	if (typeof body.access_catalogues  === 'boolean') patch.access_catalogues  = body.access_catalogues  ? 1 : 0;
	if (typeof body.access_planograms  === 'boolean') patch.access_planograms  = body.access_planograms  ? 1 : 0;
	if (typeof body.access_data        === 'boolean') patch.access_data        = body.access_data        ? 1 : 0;
	if (typeof body.access_price_lists === 'boolean') patch.access_price_lists = body.access_price_lists ? 1 : 0;
	if (typeof body.access_orders      === 'boolean') patch.access_orders      = body.access_orders      ? 1 : 0;
	if (typeof body.access_stats       === 'boolean') patch.access_stats       = body.access_stats       ? 1 : 0;
	if (typeof body.access_stats_all   === 'boolean') patch.access_stats_all   = body.access_stats_all   ? 1 : 0;
	if (typeof body.access_mail        === 'boolean') patch.access_mail        = body.access_mail        ? 1 : 0;
	if (typeof body.access_product     === 'boolean') patch.access_product     = body.access_product     ? 1 : 0;
	if (typeof body.access_forecast    === 'boolean') patch.access_forecast    = body.access_forecast    ? 1 : 0;
	if (typeof body.access_awards      === 'boolean') patch.access_awards      = body.access_awards      ? 1 : 0;
	if (typeof body.access_rest_check  === 'boolean') patch.access_rest_check  = body.access_rest_check  ? 1 : 0;
	if (typeof body.access_price_sync  === 'boolean') patch.access_price_sync  = body.access_price_sync  ? 1 : 0;
	if (typeof body.access_events      === 'boolean') patch.access_events      = body.access_events      ? 1 : 0;
	if (typeof body.access_order_conf  === 'boolean') patch.access_order_conf  = body.access_order_conf  ? 1 : 0;
	if (typeof body.access_reports     === 'boolean') patch.access_reports     = body.access_reports     ? 1 : 0;
	if (typeof body.access_knowledge   === 'boolean') patch.access_knowledge   = body.access_knowledge   ? 1 : 0;
	if (typeof body.access_credit_notes === 'boolean') patch.access_credit_notes = body.access_credit_notes ? 1 : 0;
	if (typeof body.access_q4_orders    === 'boolean') patch.access_q4_orders    = body.access_q4_orders    ? 1 : 0;
	if (typeof body.access_warehouse    === 'boolean') patch.access_warehouse    = body.access_warehouse    ? 1 : 0;
	if (typeof body.access_initiatives  === 'boolean') patch.access_initiatives  = body.access_initiatives  ? 1 : 0;
	if (typeof body.access_shop_content === 'boolean') patch.access_shop_content = body.access_shop_content ? 1 : 0;
	if (typeof body.access_tasks        === 'boolean') patch.access_tasks        = body.access_tasks        ? 1 : 0;

	if (Object.keys(patch).length === 0) error(400, 'Nothing to update');
	await updatePermissionSet(db, params.id, patch);
	return json({ ok: true });
}

export async function DELETE({ params, cookies, platform }) {
	const { db } = await requireAdmin(cookies, platform);
	await deletePermissionSet(db, params.id);
	return json({ ok: true });
}

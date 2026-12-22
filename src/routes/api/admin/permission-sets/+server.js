import { json, error } from '@sveltejs/kit';
import { verifySession } from '$lib/auth.js';
import { getAllowedUser, listPermissionSets, createPermissionSet } from '$lib/db.js';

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

export async function GET({ cookies, platform }) {
	const { db } = await requireAdmin(cookies, platform);
	const sets = await listPermissionSets(db);
	return json(sets);
}

export async function POST({ request, cookies, platform }) {
	const { db } = await requireAdmin(cookies, platform);
	const body   = await request.json();
	const name   = body.name?.trim();
	if (!name) error(400, 'Name is required');

	const id     = crypto.randomUUID();
	const access = {
		sheets:      body.access_sheets      !== false,
		sheets_edit: body.access_sheets_edit === true,
		catalogues:  body.access_catalogues  !== false,
		planograms:  body.access_planograms  !== false,
		data:        body.access_data        !== false,
		price_lists: body.access_price_lists === true,
		orders:      body.access_orders      === true,
		stats:       body.access_stats       === true,
		stats_all:   body.access_stats_all   === true,
		mail:        body.access_mail        === true,
		product:     body.access_product     === true,
		forecast:    body.access_forecast    === true,
		awards:      body.access_awards      === true,
		rest_check:  body.access_rest_check  === true,
		price_sync:  body.access_price_sync  === true,
		events:      body.access_events      === true,
		order_conf:  body.access_order_conf  === true,
		reports:     body.access_reports     === true,
		knowledge:   body.access_knowledge   === true,
		credit_notes: body.access_credit_notes === true,
		q4_orders:   body.access_q4_orders   === true,
		warehouse:   body.access_warehouse   === true,
		initiatives: body.access_initiatives === true,
		shop_content: body.access_shop_content === true,
		tasks:       body.access_tasks       === true,
	};
	await createPermissionSet(db, id, name, access);
	return json({ id, name, ...body }, { status: 201 });
}

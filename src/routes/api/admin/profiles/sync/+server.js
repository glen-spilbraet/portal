import { json } from '@sveltejs/kit';
import { runEmployeeSync } from '$lib/server/employeeSync.js';

/** POST /api/admin/profiles/sync — read the website's employee feed now (admins; Admin → Profiles). */
export async function POST({ platform }) {
	return json(await runEmployeeSync(platform, { force: true }));
}

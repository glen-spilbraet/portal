import { error } from '@sveltejs/kit';
import { verifySession } from '$lib/auth.js';
import { getAllowedUser, getUserPermissions } from '$lib/db.js';
import { sessionSecret } from '$lib/server/access.js';

/**
 * Signed-in allowed user for the Tasks / Marketing Wheel APIs. The access gate
 * has normally done this lookup already (`locals.auth`); the fallback keeps the
 * guard complete on its own.
 */
async function signedIn({ cookies, platform, locals }) {
	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');

	let auth = /** @type {any} */ (locals)?.auth;
	if (!auth?.email || !auth.user) {
		const secret = sessionSecret(platform);
		const email  = secret ? await verifySession(cookies.get('session') ?? '', secret) : null;
		if (!email) error(401, 'Unauthorised');
		const user = await getAllowedUser(db, email);
		if (!user) error(403, 'Access denied');
		auth = { email, user };
	}
	return { db, salesDb: platform?.env?.SALES_DB, user: auth.user, email: auth.email, permissions: auth.permissions };
}

/**
 * Guard for the Tasks tool: admins, and users whose permission set has the
 * `tasks` flag. Returns the `DB` and `SALES_DB` bindings (customer search
 * reads SALES_DB).
 */
export async function requireTasks(event) {
	const a = await signedIn(event);
	if (a.user.role !== 'admin') {
		const permissions = a.permissions ?? await getUserPermissions(a.db, a.user);
		if (!permissions?.tasks) error(403, "You don't have access to Tasks.");
	}
	return a;
}

/** Guard for the hidden Marketing Wheel API: admins only. */
export async function requireWheelAdmin(event) {
	const a = await signedIn(event);
	if (a.user.role !== 'admin') error(403, 'Admins only.');
	return a;
}

import { error } from '@sveltejs/kit';
import { listProfiles } from '$lib/server/profile.js';
import { feedConfigured, feedState, websiteAdminUrl } from '$lib/server/employeeSync.js';

/** Admin → Profiles: every user's profile (photo, name, title, phone) in one table. */
export async function load({ parent, platform }) {
	const { user } = await parent();
	if (user?.role !== 'admin') error(403, 'Admins only');
	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');
	const feed = feedConfigured(platform?.env) ? await feedState(db) : null;
	return { profiles: await listProfiles(db), feedOn: feedConfigured(platform?.env), feed, websiteAdmin: websiteAdminUrl(platform?.env) };
}

import { error } from '@sveltejs/kit';
import { verifySession } from '$lib/auth.js';
import { getAllowedUser } from '$lib/db.js';
import { isSynced, shownProfileOf, shownProfiles } from './employeeSync.js';

/**
 * Portal user profiles (photo, phone, title), kept by each user on /profile
 * and shown to their customers in the B2B shop. Admins may edit anyone's.
 * A user whose email is in the website's employee feed shows the website's
 * values instead and cannot be edited here (employeeSync.js).
 */

/**
 * The profile the signed-in user may edit: their own, or (admins) `email`.
 * @param {any} cookies @param {any} platform @param {string | null | undefined} email
 * @returns {Promise<{ db: any, me: string, target: string, admin: boolean }>}
 */
export async function profileTarget(cookies, platform, email) {
	const me = await verifySession(cookies.get('session') ?? '', platform?.env?.APP_SECRET ?? 'dev-secret');
	if (!me) error(401, 'Unauthorised');
	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');
	const target = String(email ?? '').trim().toLowerCase() || me;
	const admin = (await getAllowedUser(db, me))?.role === 'admin';
	if (target !== me && !admin) error(403, 'You can only edit your own profile');
	if (!(await getAllowedUser(db, target))) error(404, 'No such user');
	return { db, me, target, admin };
}

/**
 * The profile as shown: { email, role, name, first_name, department, phone, job_title, photo, profile_updated_at, synced }.
 * @param {any} db @param {string} email
 */
export const getProfile = (db, email) => shownProfileOf(db, email);

/** Every user's profile, for Admin → Profiles. @param {any} db */
export const listProfiles = (db) => shownProfiles(db);

/** Refuse a save for a profile that is the website's. @param {any} db @param {string} email */
export async function assertEditable(db, email) {
	if (await isSynced(db, email)) error(409, 'This profile is edited in the website admin');
}

/** A phone number as typed, tidied: digits, spaces, + and - only. '' = none. @param {unknown} v */
export function cleanPhone(v) {
	const s = String(v ?? '').replace(/[^\d+\s-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
	return /\d{6,}/.test(s.replace(/\D/g, '')) ? s : '';
}

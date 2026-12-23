import { error } from '@sveltejs/kit';
import { getEvent, listVenues, listEventTypes, getVenue, listParticipantLog, listEventContacts } from '$lib/server/events.js';
import { listGurus, listEventGurus, listOpenings } from '$lib/server/gurus.js';
import { tenderLang } from '$lib/guruTender.js';
import { getProductBySku } from '$lib/server/mcpProducts.js';
import { listSignups, signupLink, hostedSignupUrl, purgeOldSignupsSometimes } from '$lib/server/eventSignups.js';
import { listTasksForEvent, listBoards } from '$lib/server/tasks.js';
import { listTemplates } from '$lib/server/taskTemplates.js';
import { listAllowedUsers } from '$lib/db.js';
import { getTombolaForEvent, listEntriesAdmin, listShoutoutsAdmin } from '$lib/server/tombola.js';

export async function load({ params, parent, platform, url }) {
	const { user } = await parent();
	if (!user?.permissions?.events) error(403, "You don't have access to this section.");

	const db = platform?.env?.DB;
	if (!db) error(500, 'Database unavailable');

	const event = await getEvent(db, params.id);
	if (!event) error(404, 'Event not found');

	const [venues, types, products, venue, participantLog, gurus, eventGurus, eventContacts, openings] = await Promise.all([
		listVenues(db),
		listEventTypes(db),
		Promise.all(event.skus.map((s) => getProductBySku(db, s, undefined, url.origin).catch(() => null))),
		event.venue_id ? getVenue(db, event.venue_id) : null,
		listParticipantLog(db, event.id),
		listGurus(db),
		listEventGurus(db, event.id),
		listEventContacts(db, event.id),
		listOpenings(db, event.id),
	]);

	// Tombola tables may be missing on an environment without migration 0124 → treat as none.
	const tombola = await getTombolaForEvent(db, event.id).catch(() => null);
	const [tombolaEntries, tombolaShoutouts] = tombola
		? await Promise.all([listEntriesAdmin(db, tombola.id), listShoutoutsAdmin(db, tombola.id)])
		: [[], []];

	// Sign-up table may be missing on an environment without migration 0141 → treat as none.
	await purgeOldSignupsSometimes(db);
	const signups = await listSignups(db, event.id).catch(() => []);

	// Tasks linked to this event — only for users who can open Tasks.
	const canTasks = !!user?.permissions?.tasks;
	const [tasks, taskBoards, taskUsers, taskTemplates] = canTasks
		? await Promise.all([
			listTasksForEvent(db, event.id).catch(() => []),
			listBoards(db).catch(() => []),
			listAllowedUsers(db).catch(() => []),
			listTemplates(db).catch(() => []), // tables may be missing before migration 0148
		])
		: [[], [], [], []];

	return {
		user,
		event,
		canTasks,
		tasks,
		taskTemplates: taskTemplates.filter((t) => t.items.length > 0),
		taskBoards: taskBoards.map((b) => ({ id: b.id, name: b.name })),
		taskUsers: (taskUsers ?? []).map((u) => ({ email: u.email, name: u.first_name || u.name || u.email })),
		venues,
		types,
		products: products.filter(Boolean),
		venueContacts: venue?.contacts ?? [],
		eventContacts,
		participantLog,
		gurus,
		openings,
		tenderLang: tenderLang(venue?.country),
		eventGurus: eventGurus.map((g) => ({ ...g, proposalUrl: `${url.origin}/events/guru/${g.proposal_token}` })),
		shareUrl: `${url.origin}/events/share/${event.share_token}`,
		tombola: tombola ? { ...tombola, joinUrl: `${url.origin}/tombola/${tombola.code}`, screenUrl: `${url.origin}/tombola/${tombola.code}/screen` } : null,
		tombolaEntries,
		tombolaShoutouts,
		signups,
		hostedSignupUrl: event.signup_code ? hostedSignupUrl(event.signup_code, event.venue_country, url.origin, platform?.env) : null,
		signupLink: signupLink(event, url.origin, platform?.env),
	};
}

// Run with `npm test` (Node's own test runner; D1 is stood in for by an in-memory SQLite).
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isSynced, repsFeed, rowsByEmail, runEmployeeSync, shownProfileOf, shownProfiles, syncEmployees, websiteWebhook } from './employeeSync.js';

/** Just enough of D1 over an in-memory SQLite to run the sync's queries. */
function fakeD1(migrated = true) {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec('CREATE TABLE allowed_users (email TEXT PRIMARY KEY, role TEXT, name TEXT, first_name TEXT, department TEXT);');
	sqlite.exec(readFileSync('migrations/0097_user_profile.sql', 'utf8'));
	if (migrated) sqlite.exec(readFileSync('migrations/0146_website_employees.sql', 'utf8'));
	/** @param {string} sql @param {any[]} args */
	const stmt = (sql, args = []) => ({
		bind: (/** @type {any[]} */ ...a) => stmt(sql, a),
		first: async () => sqlite.prepare(sql).get(...args) ?? null,
		all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
		run: async () => ({ meta: { changes: sqlite.prepare(sql).run(...args).changes } }),
		_run: () => (/^\s*select/i.test(sql) ? { results: sqlite.prepare(sql).all(...args) } : (sqlite.prepare(sql).run(...args), { results: [] }))
	});
	return { sqlite, db: /** @type {any} */ ({ prepare: (/** @type {string} */ sql) => stmt(sql), batch: async (/** @type {any[]} */ list) => list.map((s) => s._run()) }) };
}

const URL_ = 'https://website.test/api/employees';
const KEY = 'feed-key';

/** @param {Record<string, any>} over */
const person = (over) => ({ id: 1, email: 'anna@example.test', name: 'Anna', full_name: null, title: 'Sælger', titles: { dk: 'Sælger', se: 'Säljare' }, phone: '+45 11 22 33 44', photo: 'https://website.test/media/anna-1.webp', team_id: 1, team: 'Salg', visible: true, ...over });

/** A stand-in for the website: serves `site.employees` with an ETag and answers 304 to a matching If-None-Match. */
function fakeWebsite() {
	/** @type {{ employees: any[], calls: { url: string, headers: Record<string, string> }[], status: number, fetch: typeof fetch }} */
	const site = {
		employees: [person({})],
		calls: [],
		status: 200,
		fetch: async (url, init) => {
			const headers = /** @type {Record<string, string>} */ (init?.headers ?? {});
			site.calls.push({ url: String(url), headers });
			if (site.status !== 200) return new Response('no', { status: site.status });
			if (headers.Authorization !== `Bearer ${KEY}`) return new Response('no', { status: 401 });
			const body = JSON.stringify({ teams: [], employees: site.employees });
			const etag = `"${body.length}-${[...body].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7)}"`;
			if (headers['If-None-Match'] === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
			return new Response(body, { headers: { ETag: etag, 'Content-Type': 'application/json' } });
		}
	};
	return site;
}

/** @type {ReturnType<typeof fakeD1>} */ let d1;
/** @type {ReturnType<typeof fakeWebsite>} */ let site;
/** @type {any} */ let env;
/** @type {any[]} */ let told;
/** @type {any} */ const notify = async (/** @type {any} */ _p, /** @type {any} */ change) => { told.push(change); };
const stored = () => /** @type {any[]} */ (d1.sqlite.prepare('SELECT * FROM website_employees ORDER BY email').all());

beforeEach(() => {
	d1 = fakeD1();
	site = fakeWebsite();
	env = { DB: d1.db, EMPLOYEE_FEED_URL: URL_, EMPLOYEE_FEED_KEY: KEY };
	told = [];
	d1.sqlite.exec(`INSERT INTO allowed_users (email, role, name, first_name, phone, job_title, photo_key) VALUES
		('anna@example.test', 'user', 'Anna Andersen', 'Anna', '11111111', 'Old title', 'profiles/anna.jpg'),
		('bo@example.test', 'user', 'Bo Berg', 'Bo', '22222222', 'Lager', 'profiles/bo.jpg')`);
});

describe('rowsByEmail', () => {
	it('takes the visible person when several share an email', () => {
		const rows = rowsByEmail([
			person({ id: 1, email: 'Marketing@Example.test', name: 'Hidden', visible: false }),
			person({ id: 2, email: 'marketing@example.test', name: 'Shown', visible: true }),
			person({ id: 3, email: 'marketing@example.test', name: 'Shown later', visible: true })
		]);
		assert.equal(rows.size, 1);
		assert.equal(rows.get('marketing@example.test')?.name, 'Shown');
	});
	it('takes the first when none of them is visible, and skips people without an email', () => {
		const rows = rowsByEmail([person({ email: null }), person({ id: 5, name: 'First', visible: false }), person({ id: 6, name: 'Second', visible: false })]);
		assert.deepEqual([...rows.keys()], ['anna@example.test']);
		assert.equal(rows.get('anna@example.test')?.employee_id, 5);
	});
	it('keeps only https photo addresses', () => {
		assert.equal(rowsByEmail([person({ photo: '/media/x.webp' })]).get('anna@example.test')?.photo, null);
	});
});

describe('syncEmployees', () => {
	it('does nothing without the address or the key', async () => {
		const res = await syncEmployees({ DB: d1.db, EMPLOYEE_FEED_URL: URL_ }, { fetch: site.fetch });
		assert.equal(res.status, 'not_configured');
		assert.equal(site.calls.length, 0);
	});

	it('stores the feed per email and sends the key', async () => {
		const res = await syncEmployees(env, { fetch: site.fetch });
		assert.deepEqual({ ok: res.ok, status: res.status, changed: res.changed, repsChanged: res.repsChanged }, { ok: true, status: 'synced', changed: 1, repsChanged: true });
		assert.equal(site.calls[0].url, URL_);
		assert.equal(site.calls[0].headers.Authorization, `Bearer ${KEY}`);
		assert.equal(site.calls[0].headers['If-None-Match'], undefined);
		const [row] = stored();
		assert.equal(row.email, 'anna@example.test');
		assert.equal(row.name, 'Anna');
		assert.equal(row.title, 'Sælger');
		assert.equal(row.photo, 'https://website.test/media/anna-1.webp');
		assert.deepEqual(JSON.parse(row.titles), { dk: 'Sælger', se: 'Säljare' });
	});

	it('sends the ETag back and leaves everything alone on 304', async () => {
		await syncEmployees(env, { fetch: site.fetch });
		const res = await syncEmployees(env, { fetch: site.fetch });
		assert.ok(site.calls[1].headers['If-None-Match']);
		assert.deepEqual({ status: res.status, changed: res.changed, repsChanged: res.repsChanged }, { status: 'unchanged', changed: 0, repsChanged: false });
		assert.equal(stored().length, 1);
	});

	it('force reads the whole feed again without If-None-Match', async () => {
		await syncEmployees(env, { fetch: site.fetch });
		const res = await syncEmployees(env, { fetch: site.fetch, force: true });
		assert.equal(site.calls[1].headers['If-None-Match'], undefined);
		assert.equal(res.status, 'unchanged');
	});

	it('updates changed people, adds new ones and removes those who left the feed', async () => {
		site.employees = [person({}), person({ id: 2, email: 'bo@example.test', name: 'Bo' })];
		await syncEmployees(env, { fetch: site.fetch });
		site.employees = [person({ photo: 'https://website.test/media/anna-2.webp' })];
		const res = await syncEmployees(env, { fetch: site.fetch });
		assert.deepEqual({ status: res.status, changed: res.changed, removed: res.removed, repsChanged: res.repsChanged }, { status: 'synced', changed: 1, removed: 1, repsChanged: true });
		assert.deepEqual(stored().map((r) => [r.email, r.photo]), [['anna@example.test', 'https://website.test/media/anna-2.webp']]);
	});

	it('a change the shop never shows (team) is stored without telling the shops', async () => {
		await syncEmployees(env, { fetch: site.fetch });
		site.employees = [person({ team: 'Marketing' })];
		const res = await syncEmployees(env, { fetch: site.fetch });
		assert.deepEqual({ changed: res.changed, repsChanged: res.repsChanged }, { changed: 1, repsChanged: false });
		assert.equal(stored()[0].team, 'Marketing');
	});

	it('keeps what it has when the website fails, and notes the error', async () => {
		await syncEmployees(env, { fetch: site.fetch });
		site.status = 500;
		const res = await syncEmployees(env, { fetch: site.fetch });
		assert.deepEqual({ ok: res.ok, status: res.status }, { ok: false, status: 'error' });
		assert.equal(stored().length, 1);
		assert.match(/** @type {any} */ (d1.sqlite.prepare('SELECT error FROM website_employee_feed').get()).error, /500/);
		site.status = 200;
		await syncEmployees(env, { fetch: site.fetch });
		assert.equal(/** @type {any} */ (d1.sqlite.prepare('SELECT error FROM website_employee_feed').get()).error, null);
	});

	it('refuses an answer that is not a feed', async () => {
		const res = await syncEmployees(env, { fetch: async () => new Response('{"hello":1}') });
		assert.equal(res.status, 'error');
	});
});

describe('runEmployeeSync', () => {
	it('tells the shops only after a sync that changed what they show', async () => {
		await runEmployeeSync({ env }, { fetch: site.fetch, notify });
		assert.deepEqual(told, [{ type: 'reps' }]);
		await runEmployeeSync({ env }, { fetch: site.fetch, notify });
		assert.equal(told.length, 1);
	});
});

describe('repsFeed and profiles', () => {
	it("answers with the website's photo, name, title and phone for a matching email, the Portal's own otherwise", async () => {
		await syncEmployees(env, { fetch: site.fetch });
		assert.deepEqual(await repsFeed(d1.db, 'https://portal.test'), {
			reps: [
				{ email: 'anna@example.test', name: 'Anna', title: 'Sælger', phone: '+45 11 22 33 44', photo: 'https://website.test/media/anna-1.webp' },
				{ email: 'bo@example.test', name: 'Bo Berg', title: 'Lager', phone: '22222222', photo: 'https://portal.test/api/img/profiles/bo.jpg' }
			]
		});
	});

	it('a synced user without a phone or photo on the website has none (no mix with the old profile)', async () => {
		site.employees = [person({ phone: null, photo: null })];
		await syncEmployees(env, { fetch: site.fetch });
		const anna = (await repsFeed(d1.db, 'https://portal.test')).reps[0];
		assert.deepEqual([anna.phone, anna.photo], [null, null]);
	});

	it('marks who is synced', async () => {
		await syncEmployees(env, { fetch: site.fetch });
		assert.equal(await isSynced(d1.db, 'Anna@example.test'), true);
		assert.equal(await isSynced(d1.db, 'bo@example.test'), false);
		assert.equal((await shownProfileOf(d1.db, 'anna@example.test'))?.synced, true);
		const bo = await shownProfileOf(d1.db, 'bo@example.test');
		assert.deepEqual([bo?.synced, bo?.photo, bo?.job_title], [false, '/api/img/profiles/bo.jpg', 'Lager']);
	});
});

describe('websiteWebhook', () => {
	/** @param {unknown} body @param {string} [key] */
	const post = (body, key = KEY) => websiteWebhook(
		new Request('https://portal.test/api/website-webhook', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
		{ env }, { fetch: site.fetch, notify }
	);

	it('refuses a wrong key, and every call when no key is set', async () => {
		assert.equal((await post({ type: 'employees' }, 'wrong')).status, 401);
		delete env.EMPLOYEE_FEED_KEY;
		assert.equal((await post({ type: 'employees' }, '')).status, 401);
		assert.equal((await post({ type: 'employees' }, 'undefined')).status, 401);
		assert.equal(site.calls.length, 0);
	});

	it('runs the sync on { type: "employees" } and tells the shops', async () => {
		const res = await post({ type: 'employees' });
		assert.equal(res.status, 200);
		assert.equal((await res.json()).status, 'synced');
		assert.equal(stored().length, 1);
		assert.deepEqual(told, [{ type: 'reps' }]);
	});

	it('ignores other types', async () => {
		const res = await post({ type: 'something-else' });
		assert.equal(res.status, 200);
		assert.equal((await res.json()).ignored, true);
		assert.equal(site.calls.length, 0);
	});

	it('answers 502 when the website cannot be read', async () => {
		site.status = 503;
		assert.equal((await post({ type: 'employees' })).status, 502);
	});
});

describe('a database without migration 0146', () => {
	it('works as before: own profiles, nobody synced, and the sync says what is missing', async () => {
		const old = fakeD1(false);
		old.sqlite.exec(`INSERT INTO allowed_users (email, role, name, phone, job_title, photo_key) VALUES ('bo@example.test', 'user', 'Bo Berg', '22222222', 'Lager', 'profiles/bo.jpg')`);
		assert.deepEqual(await repsFeed(old.db, 'https://portal.test'), { reps: [{ email: 'bo@example.test', name: 'Bo Berg', title: 'Lager', phone: '22222222', photo: 'https://portal.test/api/img/profiles/bo.jpg' }] });
		assert.equal(await isSynced(old.db, 'bo@example.test'), false);
		assert.equal((await shownProfiles(old.db))[0].synced, false);
		const res = await runEmployeeSync({ env: { ...env, DB: old.db } }, { fetch: site.fetch, notify });
		assert.deepEqual([res.ok, res.status], [false, 'error']);
		assert.match(String(res.error), /0146/);
		assert.equal(told.length, 0);
	});
});

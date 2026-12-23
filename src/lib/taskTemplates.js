/**
 * Task-template placeholders, shared by the template editor and the
 * "use template" dialog. A task name may hold [key] and [date]; its due date
 * is the given date plus the line's offset in days (negative = before).
 */

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** YYYY-MM-DD plus a number of days (may be negative) → YYYY-MM-DD, or '' without a date. */
export function addDays(date, days) {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? '');
	if (!m) return '';
	const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + (Number(days) || 0)));
	return d.toISOString().slice(0, 10);
}

/** "24 Dec 2026" */
export function fmtDate(date) {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? '');
	return m ? `${+m[3]} ${MON[+m[2] - 1]} ${m[1]}` : '';
}

/** "3 days before", "On the day", "1 day after" */
export function offsetLabel(days) {
	const n = Math.abs(Number(days) || 0);
	if (!n) return 'On the day';
	return `${n} day${n === 1 ? '' : 's'} ${days < 0 ? 'before' : 'after'}`;
}

/** Fills [key] and [date] in a task name; an empty value leaves the placeholder in. */
export function fillName(name, key, date) {
	let out = String(name ?? '');
	if (key?.trim()) out = out.replace(/\[key\]/gi, key.trim());
	if (date) out = out.replace(/\[date\]/gi, fmtDate(date));
	return out;
}

export const usesKey = (tpl) => (tpl?.items ?? []).some((i) => /\[key\]/i.test(i.name ?? ''));

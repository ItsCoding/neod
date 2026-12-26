import { addDays } from "./notes-db-todo.js";
import type {
	DbColumn,
	DbDateValue,
	DbRemind,
	DbReminderValue,
	DbRepeat,
	DbSchema,
} from "./notes-db-types.js";
import { usableInstant } from "./notes-db-value.js";
import { dayOfInstant, instantOf, timeOfInstant } from "./notes-db-zone.js";

// Reminders and repeats of to-dos: the next date of a rule, when to remind, and the words for both. Pure: the zone, the
// moment and the set time for dates without one are given.

/** The time a date without a time counts as, unless the owner chose another. */
export const DB_DAY_TIME = "09:00";

/** The column of the "reminder" role, or null. */
export function dbReminderColumn(schema: DbSchema): DbColumn | null {
	const id = schema.roles.reminder?.column;
	return (
		schema.columns.find((c) => c.id === id && c.type === "reminder") ?? null
	);
}

const object = (value: unknown): Record<string, unknown> | null =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;

const BEFORE: readonly unknown[] = [0, 10, 60, "day"];
const EVERY: readonly unknown[] = ["day", "week", "month", "year"];
const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;
const PLAIN_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const whole = (v: unknown, most: number): boolean =>
	Number.isInteger(v) && (v as number) >= 1 && (v as number) <= most;
const time = (v: unknown): boolean =>
	v === undefined || (typeof v === "string" && PLAIN_TIME.test(v));

/**
 * What of a stored value this neod understands, or null. A look at the shape only, as `asDate`: what is stored went through
 * the full check, and this runs for every entry. A part of a later neod is as if it were not there.
 */
export function asReminder(value: unknown): DbReminderValue | null {
	const found = object(value);
	if (!found) return null;
	const remind = object(found.remind);
	const repeat = object(found.repeat);
	const result: DbReminderValue = {};
	// Nonsense in a stored rule would throw, or look for a weekday that is none for ever.
	if (
		remind &&
		(BEFORE.includes(remind.before) ||
			(usableInstant(remind.at) && time(remind.time)))
	)
		result.remind = remind as unknown as DbRemind;
	if (
		repeat &&
		EVERY.includes(repeat.every) &&
		(repeat.from === "due" || repeat.from === "done") &&
		(repeat.days === undefined ||
			(Array.isArray(repeat.days) && repeat.days.every((d) => whole(d, 7)))) &&
		(repeat.day === undefined || whole(repeat.day, 31)) &&
		time(repeat.time)
	)
		result.repeat = repeat as unknown as DbRepeat;
	return result;
}

// --- days -------------------------------------------------------------------------------------------------------------

const DAY = 86_400_000;
const dayNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY;
const between = (from: string, to: string): number =>
	dayNumber(to) - dayNumber(from);
/** 1 is Monday. */
const weekday = (day: string): number => ((dayNumber(day) + 3) % 7) + 1;
const parts = (day: string): [number, number, number] => [
	Number(day.slice(0, 4)),
	Number(day.slice(5, 7)),
	Number(day.slice(8, 10)),
];
/** The day of a month (1-12, or beyond for a later year), or its last one. */
function dayIn(year: number, month: number, day: number): string {
	const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return new Date(Date.UTC(year, month - 1, Math.min(day, last)))
		.toISOString()
		.slice(0, 10);
}

/**
 * The day of the month a rule wants: its own, as long as the due date still is that day (or the last of a shorter month).
 * A due date moved elsewhere since counts instead.
 */
function wantedDay(rule: DbRepeat, due: string): number {
	const [year, month, day] = parts(due);
	return rule.day !== undefined &&
		dayIn(year, month, rule.day) === dayIn(year, month, day)
		? rule.day
		: day;
}

/** The first day of the rule that is after `due` and not before `first`. */
function ruleDay(rule: DbRepeat, due: string, first: string): string {
	const gap = Math.max(1, between(due, first));
	if (rule.every === "day") return addDays(due, gap);
	if (rule.every === "week") {
		if (!rule.days?.length) return addDays(due, Math.ceil(gap / 7) * 7);
		let day = addDays(due, gap);
		while (!rule.days.includes(weekday(day))) day = addDays(day, 1);
		return day;
	}
	const wanted = wantedDay(rule, due);
	const [year, month] = parts(due);
	const [toYear, toMonth] = parts(first);
	const step = rule.every === "month" ? 1 : 12;
	const months = (toYear - year) * 12 + (toMonth - month);
	for (let k = Math.max(0, Math.floor(months / step)); ; k++) {
		const day = dayIn(year, month + k * step, wanted);
		if (day > due && day >= first) return day;
	}
}

/** The same, counted from the day it was done: a week, a month or a year after it, or the next chosen weekday. */
function doneDay(rule: DbRepeat, done: string): string {
	if (rule.every === "day") return addDays(done, 1);
	if (rule.every === "week") {
		if (!rule.days?.length) return addDays(done, 7);
		let day = addDays(done, 1);
		while (!rule.days.includes(weekday(day))) day = addDays(day, 1);
		return day;
	}
	const [year, month, day] = parts(done);
	return dayIn(year, month + (rule.every === "month" ? 1 : 12), day);
}

/**
 * An instant moved by calendar days at its wanted time of day: `kept` while that one still explains where it stands,
 * else the time it has. `keep` is what to remember when the night it lands on does not have that time.
 */
function movedAt(
	at: number,
	days: number,
	kept: string | undefined,
	timeZone: string,
): { at: number; keep?: string } {
	const day = dayOfInstant(at, timeZone);
	const wanted =
		kept !== undefined && instantOf(day, kept, timeZone) === at
			? kept
			: timeOfInstant(at, timeZone);
	const to = instantOf(addDays(day, days), wanted, timeZone);
	return timeOfInstant(to, timeZone) === wanted
		? { at: to }
		: { at: to, keep: wanted };
}

/** An instant moved by whole calendar days, at the same time on the zone's clock. */
const shifted = (at: number, days: number, timeZone: string): number =>
	instantOf(
		addDays(dayOfInstant(at, timeZone), days),
		timeOfInstant(at, timeZone),
		timeZone,
	);

export interface DbOccurrence {
	due: DbDateValue;
	/** The cell of the next entry: the rule moved on, a chosen reminder time moved with the date. */
	value: DbReminderValue;
}

/**
 * The next date of a repeating to-do that is done now, or null: no rule this neod knows, or past its `until`. One date
 * only, however long it was overdue. Its end is what is "due"; the start keeps its distance to it.
 */
export function nextOccurrence({
	due,
	value,
	doneAt,
	timeZone,
}: {
	due: DbDateValue;
	value: unknown;
	/** When it was ticked. */
	doneAt: number;
	timeZone: string;
}): DbOccurrence | null {
	const known = asReminder(value);
	const rule = known?.repeat;
	if (!known || !rule) return null;
	const dayOf = (v: string | number): string =>
		typeof v === "string" ? v : dayOfInstant(v, timeZone);
	const end = dayOf(due.end ?? due.start);
	const today = dayOfInstant(doneAt, timeZone);
	const to =
		rule.from === "done" ? doneDay(rule, today) : ruleDay(rule, end, today);
	// Past the year 9999 there is no day.
	if (!PLAIN_DAY.test(to) || (rule.until !== undefined && to > rule.until))
		return null;
	const days = between(end, to);
	let next: DbDateValue;
	/** The wanted time of day, when the night of the next one does not have it. */
	let kept: string | undefined;
	if (due.time) {
		const moved = movedAt(due.end ?? due.start, days, rule.time, timeZone);
		const at = moved.at;
		kept = moved.keep;
		next = { time: true, start: at };
		if (due.end !== undefined) {
			next.start = Math.min(at, shifted(due.start, days, timeZone));
			next.end = at;
		}
	} else {
		next = { time: false, start: addDays(due.start, days) };
		if (due.end !== undefined) next.end = addDays(due.end, days);
	}
	const moved = { ...(value as DbReminderValue) };
	const { time: _old, ...repeat } = rule;
	moved.repeat = {
		...repeat,
		...(rule.from === "due" && (rule.every === "month" || rule.every === "year")
			? { day: wantedDay(rule, end) }
			: {}),
		...(kept === undefined ? {} : { time: kept }),
	};
	if (known.remind && "at" in known.remind) {
		const { time: wanted, ...remind } = known.remind;
		const to = movedAt(remind.at, days, wanted, timeZone);
		moved.remind = {
			...remind,
			at: to.at,
			...(to.keep === undefined ? {} : { time: to.keep }),
		};
	}
	return { due: next, value: moved };
}

// --- when to remind ---------------------------------------------------------------------------------------------------

/** When a to-do is due: at the end of its date; a date without a time counts as `dayTime`. */
export function dueInstant(
	due: DbDateValue,
	dayTime: string,
	timeZone: string,
): number {
	const end = due.end ?? due.start;
	return typeof end === "number" ? end : instantOf(end, dayTime, timeZone);
}

/** The instant of the reminder. "1 day before" is the same time on the calendar day before, also over a clock change. */
export function remindAt(
	due: DbDateValue,
	remind: DbRemind,
	dayTime: string,
	timeZone: string,
): number {
	if ("at" in remind) return remind.at;
	if (remind.before !== "day")
		return dueInstant(due, dayTime, timeZone) - remind.before * 60_000;
	const end = due.end ?? due.start;
	return typeof end === "number"
		? shifted(end, -1, timeZone)
		: instantOf(addDays(end, -1), dayTime, timeZone);
}

/**
 * What makes a reminder the one it is: the entry, its due date as stored and the reminder. Not the set time of day, so that
 * changing it does not send again what was sent.
 */
export const remindKey = (
	databaseId: string,
	entryId: string,
	due: DbDateValue,
	remind: DbRemind,
): string =>
	`${databaseId}:${entryId}:${due.end ?? due.start}:${"at" in remind ? `a${remind.at}` : `b${remind.before}`}`;

// --- words ------------------------------------------------------------------------------------------------------------

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

/** "Thu 31 Dec" */
export const shortDay = (day: string): string => {
	const [, month, number] = parts(day);
	return `${WEEKDAYS[weekday(day) - 1]} ${number} ${MONTHS[month - 1]}`;
};

/** "daily", "Thu and Sun", "monthly"; "" for a rule of a later neod. */
export function repeatWords(rule: DbRepeat): string {
	if (rule.every === "week" && rule.days?.length) {
		const names = [...new Set(rule.days)]
			.sort((a, b) => a - b)
			.map((d) => WEEKDAYS[d - 1] as string);
		const last = names.pop() as string;
		return names.length ? `${names.join(", ")} and ${last}` : last;
	}
	return (
		{ day: "daily", week: "weekly", month: "monthly", year: "yearly" }[
			rule.every
		] ?? ""
	);
}

/** How a day and a time ("08:30") are written in the text of a cell. */
export interface DayAndTime {
	day: (day: string) => string;
	time: (time: string) => string;
}

const FIXED_WORDS: DayAndTime = { day: shortDay, time: (time) => time };

/**
 * What a cell of a reminder column says. The panel passes the owner's date and time form; search, export and everything
 * else that leaves the screen keep the fixed one.
 */
export function reminderValueText(
	value: unknown,
	timeZone = "UTC",
	form: DayAndTime = FIXED_WORDS,
): string {
	const known = asReminder(value);
	const said: string[] = [];
	const remind = known?.remind;
	if (remind)
		said.push(
			"at" in remind
				? `Reminder ${form.day(dayOfInstant(remind.at, timeZone))}, ${form.time(timeOfInstant(remind.at, timeZone))}`
				: {
						0: "At the due time",
						10: "10 minutes before",
						60: "1 hour before",
						day: "1 day before",
					}[remind.before],
		);
	const words = known?.repeat ? repeatWords(known.repeat) : "";
	if (words) said.push(`repeats ${words}`);
	return said.join(", ");
}

/**
 * The text of a reminder's message: how far the due time is from now, the list, and the rule it repeats by. Never
 * anything of a page.
 */
export function reminderText({
	due,
	value,
	now,
	list,
	dayTime,
	timeZone,
}: {
	due: DbDateValue;
	value: unknown;
	now: number;
	list: string;
	dayTime: string;
	timeZone: string;
}): string {
	const at = dueInstant(due, dayTime, timeZone);
	const day = dayOfInstant(at, timeZone);
	const days = between(dayOfInstant(now, timeZone), day);
	const time = timeOfInstant(at, timeZone);
	const near =
		days === 0
			? "today"
			: days === 1
				? "tomorrow"
				: days === -1
					? "yesterday"
					: shortDay(day);
	const minutes = Math.round((at - now) / 60_000);
	// A whole day is over when the day is, not at the set time.
	const over = due.time ? minutes < 0 : days < 0;
	let words: string;
	if (!due.time) words = `${over ? "Was due" : "Due"} ${near}`;
	else if (minutes === 0) words = "Due now";
	else if (over)
		words = days === 0 ? `Was due at ${time}` : `Was due ${near} at ${time}`;
	else if (minutes < 60) words = `Due in ${minutes} minutes, at ${time}`;
	else if (minutes === 60) words = `Due in 1 hour, at ${time}`;
	else words = `Due ${near} at ${time}`;
	const rule = asReminder(value)?.repeat;
	const repeats = rule ? repeatWords(rule) : "";
	return `${words} · ${list}${repeats ? ` · repeats ${repeats}` : ""}`;
}

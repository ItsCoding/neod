import { DB_DUE_GROUPS, NOTES_DB_WEEK_DAYS } from "./notes-db-api.js";
import {
	compareOwnOrder,
	type DbGroup,
	type DbSpan,
	dayCounter,
	plainDay,
	spanOf,
} from "./notes-db-query.js";
import type { DbColumn, DbEntry, DbSchema } from "./notes-db-types.js";

// To-do lists and calendars: what "done" and "due" are in a database, the groups of a to-do list and the entries of a range
// of days. The present moment and the day that counts as today are always given. Pure.

const DAY = 86_400_000;

const dayText = (n: number): string =>
	new Date(n * DAY).toISOString().slice(0, 10);

/** The day an instant is on in a time zone. */
export const dayOfInstant = (at: number, timeZone: string): string =>
	dayText(dayCounter(timeZone)(at));

export const addDays = (day: string, days: number): string =>
	dayText(plainDay(day) + days);

export type DbDone =
	| {
			ok: true;
			column: DbColumn;
			/** The choice that means done; absent for a tick column. */
			option?: string;
	  }
	/** In words for the owner. */
	| { ok: false; message: string };

/** What "done" is in a database, or why it is nothing. */
export function dbDone(schema: DbSchema): DbDone {
	const role = schema.roles.done;
	const no = (message: string): DbDone => ({ ok: false, message });
	if (!role) return no("This list has no “done” yet. Choose one first.");
	const column = schema.columns.find((c) => c.id === role.column);
	if (!column)
		return no("The column for “done” was deleted. Choose one again.");
	if (column.type === "checkbox" && role.option === undefined)
		return { ok: true, column };
	if (column.type !== "choice" || role.option === undefined)
		return no("The column for “done” was changed. Choose one again.");
	return column.options?.some((o) => o.id === role.option)
		? { ok: true, column, option: role.option }
		: no("The choice for “done” was deleted. Choose one again.");
}

/** The date column that says when an entry is due, or null. */
export function dbDueColumn(schema: DbSchema): DbColumn | null {
	const id = schema.roles.due?.column;
	return schema.columns.find((c) => c.id === id && c.type === "date") ?? null;
}

export const isDone = (
	done: Extract<DbDone, { ok: true }>,
	entry: DbEntry,
): boolean => entry.values[done.column.id] === (done.option ?? true);

export interface DbDueContext {
	timeZone: string;
	/** The day that counts as today. */
	today: string;
	/** Epoch milliseconds: a time of today is over when it has passed. */
	now: number;
}

/** By when a date is due: at its end. A whole day comes before the times of that day. */
export const compareDue = (a: DbSpan, b: DbSpan): number =>
	a.last - b.last || Number(a.timed) - Number(b.timed) || a.end - b.end;

type Row = { entry: DbEntry; due: DbSpan | null };

const byDue = (a: Row, b: Row): number =>
	(a.due && b.due
		? compareDue(a.due, b.due)
		: Number(!a.due) - Number(!b.due)) || compareOwnOrder(a.entry, b.entry);

/**
 * The entries of a to-do list in its groups (`DB_DUE_GROUPS`, all of them, also empty ones), each by due time, then own
 * order. Deleted entries are left out.
 */
export function groupDue(
	schema: DbSchema,
	entries: Iterable<DbEntry>,
	ctx: DbDueContext,
): DbGroup[] {
	const done = dbDone(schema);
	const column = dbDueColumn(schema);
	const dayOf = dayCounter(ctx.timeZone);
	const today = plainDay(ctx.today);
	const rows = new Map<string, Row[]>(DB_DUE_GROUPS.map((key) => [key, []]));
	for (const entry of entries) {
		if (entry.deletedAt !== null) continue;
		const due = column ? spanOf(entry.values[column.id], dayOf) : null;
		const key =
			done.ok && isDone(done, entry)
				? "done"
				: !due
					? "none"
					: (due.timed ? due.end < ctx.now : due.last < today)
						? "overdue"
						: due.last <= today
							? "today"
							: due.last <= today + NOTES_DB_WEEK_DAYS
								? "week"
								: "later";
		rows.get(key)?.push({ entry, due });
	}
	return DB_DUE_GROUPS.map((key) => ({
		key,
		label: "",
		entries: (rows.get(key) as Row[]).sort(byDue).map((r) => r.entry),
	}));
}

/**
 * The entries whose date in `column` touches the days `from` to `to`, by date, and how many have no date there. `entries`
 * are those that match what the view asks for.
 */
export function entriesInRange(
	entries: Iterable<DbEntry>,
	column: string,
	range: { from: string; to: string; timeZone: string },
): { entries: DbEntry[]; undated: number } {
	const dayOf = dayCounter(range.timeZone);
	const from = plainDay(range.from);
	const to = plainDay(range.to);
	const found: { entry: DbEntry; span: DbSpan }[] = [];
	let undated = 0;
	for (const entry of entries) {
		if (entry.deletedAt !== null) continue;
		const span = spanOf(entry.values[column], dayOf);
		if (!span) undated++;
		else if (span.first <= to && span.last >= from) found.push({ entry, span });
	}
	found.sort(
		(a, b) =>
			a.span.first - b.span.first ||
			Number(a.span.timed) - Number(b.span.timed) ||
			a.span.start - b.span.start ||
			a.span.end - b.span.end ||
			compareOwnOrder(a.entry, b.entry),
	);
	return { entries: found.map((f) => f.entry), undated };
}

/** How deep blocks may be nested, and how many nodes and values they may hold together. */
const CONTENT_DEPTH = 64;
const CONTENT_VALUES = 200_000;

/**
 * Whether this can be written into a page: a list of elements (a type and at least one child) down to texts. What an element
 * carries beside is kept as it is, and never run.
 */
export function isPageContent(blocks: unknown[]): boolean {
	let values = 0;
	const plain = (value: unknown, depth: number): boolean => {
		if (++values > CONTENT_VALUES || depth > CONTENT_DEPTH) return false;
		if (value === null || typeof value !== "object") return true;
		return Object.keys(value).every(
			(key) =>
				key !== "__proto__" &&
				plain((value as Record<string, unknown>)[key], depth + 1),
		);
	};
	const node = (value: unknown, depth: number, top: boolean): boolean => {
		if (depth > CONTENT_DEPTH) return false;
		if (typeof value !== "object" || value === null || Array.isArray(value))
			return false;
		const { text, type, children } = value as Record<string, unknown>;
		if (children === undefined) return !top && typeof text === "string";
		return (
			typeof type === "string" &&
			Array.isArray(children) &&
			children.length > 0 &&
			children.every((child) => node(child, depth + 1, false))
		);
	};
	return (
		blocks.length > 0 &&
		plain(blocks, 0) &&
		blocks.every((block) => node(block, 0, true))
	);
}

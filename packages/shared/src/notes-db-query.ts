import {
	type DbColumn,
	DbDay,
	type DbEntry,
	type DbFilter,
	type DbSchema,
	type DbSort,
	DbThingValue,
	isKnownColumnType,
	TITLE_COLUMN,
} from "./notes-db-types.js";
import { asDate, valueText } from "./notes-db-value.js";

// Filter, sort, group and sums over the entries of a database. The same on server and web: the time zone and the present
// moment are given, and texts are compared by a rule of our own, not by the locale of whoever runs it. Pure.

export interface DbContext {
	/** IANA name, such as `Europe/Berlin`: says which day an instant is on. An unknown one counts as UTC. */
	timeZone: string;
	/** Epoch milliseconds. */
	now: number;
	/** The title of a page a page column points to. */
	pageTitle?: (pageId: string) => string | undefined;
	/** The words of a status column for an entry, such as "Running". */
	statusText?: (entry: DbEntry, column: DbColumn) => string | undefined;
}

const DAY = 86_400_000;
/** Every offset of a time zone, and every change of one, falls on a quarter of an hour. */
const QUARTER = 900_000;

/** The number of the calendar day (from 1970-01-01) an instant is on in a time zone. */
export function dayCounter(timeZone: string): (at: number) => number {
	const format = (zone: string) =>
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			calendar: "gregory",
			hourCycle: "h23",
			era: "short",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
		});
	let formatter: Intl.DateTimeFormat;
	try {
		formatter = format(timeZone);
	} catch {
		formatter = format("UTC");
	}
	// Asking Intl for 10,000 instants is slow; the offset is the same for a quarter of an hour.
	const offsets = new Map<number, number>();
	return (at) => {
		const quarter = Math.floor(at / QUARTER);
		let offset = offsets.get(quarter);
		if (offset === undefined) {
			const start = quarter * QUARTER;
			const part: Record<string, string> = {};
			for (const { type, value } of formatter.formatToParts(start))
				part[type] = value;
			const year = Number(part.year);
			const wall = new Date(0);
			wall.setUTCFullYear(
				part.era === "BC" ? 1 - year : year,
				Number(part.month) - 1,
				Number(part.day),
			);
			wall.setUTCHours(Number(part.hour), Number(part.minute), 0, 0);
			offset = wall.getTime() - start;
			offsets.set(quarter, offset);
		}
		return Math.floor((at + offset) / DAY);
	};
}

export const plainDay = (day: string): number =>
	Date.parse(`${day}T00:00:00Z`) / DAY;

export interface DbSpan {
	/** Day numbers. */
	first: number;
	last: number;
	timed: boolean;
	/** The instant of the start and of the end; of a plain day, the day number times a day. */
	start: number;
	end: number;
}

export function spanOf(
	value: unknown,
	dayOf: (at: number) => number,
): DbSpan | null {
	const date = asDate(value);
	if (!date) return null;
	if (!date.time) {
		const first = plainDay(date.start);
		const last = plainDay(date.end ?? date.start);
		return { first, last, timed: false, start: first * DAY, end: last * DAY };
	}
	const end = date.end ?? date.start;
	return {
		first: dayOf(date.start),
		last: dayOf(end),
		timed: true,
		start: date.start,
		end,
	};
}

const ASCII = /^[\x20-\x7e\n]*$/;

/**
 * A text as it is searched: accents and case do not count, "ß" is "ss". Any part of it can be found, also of a number.
 */
export function searchable(text: string): string {
	// Most texts are plain ASCII and need no taking apart.
	return ASCII.test(text)
		? text.toLowerCase()
		: text
				.normalize("NFKD")
				.replace(/\p{M}/gu, "")
				.toLowerCase()
				.replace(/ß/g, "ss");
}

/**
 * A text as it is sorted: as `searchable`, and a run of digits counts as the number it is (its length goes in front of
 * it). Then plain code unit order: the same on every machine, whatever its language.
 */
export function foldText(text: string): string {
	return searchable(text).replace(/\d+/g, (run) => {
		const digits = run.replace(/^0+(?=\d)/, "");
		return `0${String.fromCharCode(digits.length)}${digits}`;
	});
}

const order = <T extends string | number>(a: T, b: T): number =>
	a < b ? -1 : a > b ? 1 : 0;

/** The order of texts in every list: by `foldText`, then by the text itself. */
export const compareText = (a: string, b: string): number =>
	order(foldText(a), foldText(b)) || order(a, b);

/** The order without a sort: the sort key, then the id (two devices can make the same key). */
export const compareOwnOrder = (a: DbEntry, b: DbEntry): number =>
	order(a.sort, b.sort) || order(a.id, b.id);

const columnOf = (schema: DbSchema, id: string): DbColumn | undefined =>
	schema.columns.find((c) => c.id === id);

const titleColumn: DbColumn = { id: TITLE_COLUMN, name: "", type: "text" };

const refColumn = (schema: DbSchema, ref: string): DbColumn | undefined =>
	ref === TITLE_COLUMN ? titleColumn : columnOf(schema, ref);

const rawValue = (entry: DbEntry, column: DbColumn): unknown =>
	column === titleColumn
		? entry.title
		: Object.hasOwn(entry.values, column.id)
			? entry.values[column.id]
			: undefined;

/** What a cell says, with what only the caller knows: page titles and statuses. */
function cellText(entry: DbEntry, column: DbColumn, ctx: DbContext): string {
	if (column.type === "status") return ctx.statusText?.(entry, column) ?? "";
	const value = rawValue(entry, column);
	if (column.type === "page")
		return typeof value === "string" ? (ctx.pageTitle?.(value) ?? "") : "";
	return valueText(column, value);
}

/** The thing a status column is about: the first filled one of its thing columns. */
export function statusSource(
	column: DbColumn,
	entry: DbEntry,
): DbThingValue | null {
	for (const from of column.from ?? []) {
		const thing = DbThingValue.safeParse(entry.values[from]);
		if (thing.success) return thing.data;
	}
	return null;
}

/** The positions of the chosen options in the column, lowest first; a deleted choice counts for nothing. */
function positions(column: DbColumn, value: unknown): number[] {
	const ids = Array.isArray(value) ? value : [value];
	const found: number[] = [];
	for (const id of ids) {
		const at = column.options?.findIndex((o) => o.id === id) ?? -1;
		if (at >= 0) found.push(at);
	}
	return found.sort(order);
}

// --- filter -----------------------------------------------------------------------------------------------------------

type Predicate = (entry: DbEntry) => boolean;

const texts = (value: unknown): string[] =>
	(Array.isArray(value) ? value : [value]).filter(
		(v): v is string => typeof v === "string" && v !== "",
	);

/**
 * One condition as a test, or null if it says nothing (column gone, operator unknown or not for this type, value missing):
 * such a condition is kept in the view and skipped.
 *
 * Operators: empty, notEmpty for every column. Text, link, title, status, page, thing: is, isNot, contains, notContains
 * (page and thing: is/isNot take a page id or "kind:id"). Number: is, isNot, gt, gte, lt, lte. Checkbox: is. Choice:
 * is, isNot with one id or several. Several choices: contains, notContains. File: contains. Date: on, before, after,
 * between ([first, last]), today, tomorrow, yesterday, next7 (the 7 days after today), last7, overdue.
 */
function predicate(
	schema: DbSchema,
	ref: string,
	op: string,
	value: unknown,
	ctx: DbContext,
	dayOf: (at: number) => number,
): Predicate | null {
	const column = refColumn(schema, ref);
	if (!column) return null;
	const { type } = column;
	const known = isKnownColumnType(type);
	const filled: Predicate =
		type === "choice" || type === "choices"
			? (e) => positions(column, rawValue(e, column)).length > 0
			: type === "status"
				? (e) => cellText(e, column, ctx) !== ""
				: (e) => {
						const v = rawValue(e, column);
						return v !== undefined && v !== null && v !== "";
					};
	if (op === "empty") return (e) => !filled(e);
	if (op === "notEmpty") return filled;
	if (!known) return null;
	const not = (p: Predicate | null): Predicate | null => p && ((e) => !p(e));

	if (type === "number") {
		if (typeof value !== "number" || !Number.isFinite(value)) return null;
		const test =
			(check: (n: number) => boolean): Predicate =>
			(e) => {
				const n = rawValue(e, column);
				return typeof n === "number" && check(n);
			};
		if (op === "is") return test((n) => n === value);
		if (op === "isNot") return not(test((n) => n === value));
		if (op === "gt") return test((n) => n > value);
		if (op === "gte") return test((n) => n >= value);
		if (op === "lt") return test((n) => n < value);
		if (op === "lte") return test((n) => n <= value);
		return null;
	}
	if (type === "checkbox") {
		if (op !== "is" || typeof value !== "boolean") return null;
		return (e) => (rawValue(e, column) === true) === value;
	}
	if (type === "date") return datePredicate(column, op, value, ctx, dayOf);
	if (type === "choice" || type === "choices") {
		const wanted = new Set(texts(value));
		if (!wanted.size) return null;
		const any: Predicate = (e) => {
			const v = rawValue(e, column);
			return (Array.isArray(v) ? v : [v]).some((id) =>
				wanted.has(id as string),
			);
		};
		const [is, isNot] =
			type === "choice" ? ["is", "isNot"] : ["contains", "notContains"];
		return op === is ? any : op === isNot ? not(any) : null;
	}
	if (typeof value !== "string" || value === "") return null;
	const wanted = searchable(value);
	const contains: Predicate = (e) =>
		searchable(cellText(e, column, ctx)).includes(wanted);
	if (op === "contains") return contains;
	if (op === "notContains") return not(contains);
	if (type === "file") return null;
	const is: Predicate =
		type === "page"
			? (e) => rawValue(e, column) === value
			: type === "thing"
				? (e) => {
						const thing = DbThingValue.safeParse(rawValue(e, column)).data;
						return !!thing && `${thing.kind}:${thing.id}` === value;
					}
				: (e) => searchable(cellText(e, column, ctx)) === wanted;
	return op === "is" ? is : op === "isNot" ? not(is) : null;
}

function datePredicate(
	column: DbColumn,
	op: string,
	value: unknown,
	ctx: DbContext,
	dayOf: (at: number) => number,
): Predicate | null {
	const today = dayOf(ctx.now);
	const span =
		(check: (s: DbSpan) => boolean): Predicate =>
		(e) => {
			const s = spanOf(rawValue(e, column), dayOf);
			return s !== null && check(s);
		};
	/** Some day of the entry is within these. */
	const within = (first: number, last: number) =>
		span((s) => s.first <= last && s.last >= first);
	const day = (v: unknown): number | null =>
		DbDay.safeParse(v).success ? plainDay(v as string) : null;
	switch (op) {
		case "today":
			return within(today, today);
		case "tomorrow":
			return within(today + 1, today + 1);
		case "yesterday":
			return within(today - 1, today - 1);
		case "next7":
			return within(today + 1, today + 7);
		case "last7":
			return within(today - 7, today - 1);
		case "overdue":
			// A time is over when it has passed, a day when the day has.
			return span((s) => (s.timed ? s.end < ctx.now : s.last < today));
		case "between": {
			const [a, b] = Array.isArray(value) ? value : [];
			const first = day(a);
			const last = day(b);
			return first === null || last === null ? null : within(first, last);
		}
		default: {
			const at = day(value);
			if (at === null) return null;
			if (op === "on") return within(at, at);
			if (op === "before") return span((s) => s.first < at);
			if (op === "after") return span((s) => s.last > at);
			return null;
		}
	}
}

function filterTest(
	schema: DbSchema,
	filter: DbFilter | undefined,
	ctx: DbContext,
	dayOf: (at: number) => number,
): Predicate | null {
	const tests: Predicate[] = [];
	for (const c of filter?.conditions ?? []) {
		const test = predicate(schema, c.column, c.op, c.value, ctx, dayOf);
		if (test) tests.push(test);
	}
	if (!tests.length) return null;
	return filter?.match === "any"
		? (e) => tests.some((t) => t(e))
		: (e) => tests.every((t) => t(e));
}

/** All words of the search somewhere in the title or in what the cells say. */
function searchTest(
	schema: DbSchema,
	search: string | undefined,
	ctx: DbContext,
): Predicate | null {
	const words = (search ?? "").split(/\s+/).filter(Boolean).map(searchable);
	if (!words.length) return null;
	return (entry) => {
		const all = [entry.title];
		for (const column of schema.columns) {
			const text = cellText(entry, column, ctx);
			if (text) all.push(text);
		}
		const folded = searchable(all.join("\n"));
		return words.every((word) => folded.includes(word));
	};
}

// --- sort -------------------------------------------------------------------------------------------------------------

/** What an entry is sorted by in one column; null is empty. */
type SortKey = readonly (string | number)[] | null;

function keyOf(
	column: DbColumn,
	ctx: DbContext,
	dayOf: (at: number) => number,
): (entry: DbEntry) => SortKey {
	const text = (value: string): SortKey =>
		value === "" ? null : [foldText(value), value];
	switch (column.type) {
		case "number":
			return (e) => {
				const v = rawValue(e, column);
				return typeof v === "number" ? [v] : null;
			};
		case "checkbox":
			return (e) => [rawValue(e, column) === true ? 1 : 0];
		case "date":
			return (e) => {
				const s = spanOf(rawValue(e, column), dayOf);
				// By day; a whole day before the times of that day.
				return s && [s.first, s.timed ? 1 : 0, s.start, s.end];
			};
		case "choice":
		case "choices":
			return (e) => {
				const found = positions(column, rawValue(e, column));
				return found.length ? found : null;
			};
		default:
			return (e) => text(cellText(e, column, ctx));
	}
}

function compareKeys(
	a: readonly (string | number)[],
	b: readonly (string | number)[],
): number {
	const length = Math.min(a.length, b.length);
	for (let i = 0; i < length; i++) {
		const x = a[i] as string | number;
		const y = b[i] as string | number;
		if (x !== y) return x < y ? -1 : 1;
	}
	return a.length - b.length;
}

/** A new array. Empty values come last in both directions; equal entries keep the own order. */
export function sortEntries(
	schema: DbSchema,
	entries: Iterable<DbEntry>,
	sorts: readonly DbSort[] | undefined,
	ctx: DbContext,
): DbEntry[] {
	const dayOf = dayCounter(ctx.timeZone);
	const by: { key: (entry: DbEntry) => SortKey; sign: number }[] = [];
	for (const sort of sorts ?? []) {
		const column = refColumn(schema, sort.column);
		if (column)
			by.push({
				key: keyOf(column, ctx, dayOf),
				sign: sort.dir === "desc" ? -1 : 1,
			});
	}
	if (!by.length) return [...entries].sort(compareOwnOrder);
	// Every key is worked out once, not at every comparison.
	const rows = Array.from(entries, (entry) => ({
		entry,
		keys: by.map((s) => s.key(entry)),
	}));
	rows.sort((a, b) => {
		for (let i = 0; i < by.length; i++) {
			const x = a.keys[i] ?? null;
			const y = b.keys[i] ?? null;
			if (x === null || y === null) {
				if (x === y) continue;
				return x === null ? 1 : -1;
			}
			const found = compareKeys(x, y);
			if (found) return found * (by[i] as { sign: number }).sign;
		}
		return compareOwnOrder(a.entry, b.entry);
	});
	return rows.map((row) => row.entry);
}

export interface DbQuery {
	/** The filter of the view, or one's own. */
	filter?: DbFilter;
	/** The extra filter of the place the database is shown in; both have to hold. */
	extra?: DbFilter;
	search?: string;
	sorts?: DbSort[];
}

/** The entries to show: not deleted, filtered, searched and sorted. */
export function queryEntries(
	schema: DbSchema,
	entries: Iterable<DbEntry>,
	query: DbQuery,
	ctx: DbContext,
): DbEntry[] {
	const dayOf = dayCounter(ctx.timeZone);
	const tests = [
		filterTest(schema, query.filter, ctx, dayOf),
		filterTest(schema, query.extra, ctx, dayOf),
		searchTest(schema, query.search, ctx),
	].filter((t) => t !== null);
	const found: DbEntry[] = [];
	for (const entry of entries)
		if (entry.deletedAt === null && tests.every((t) => t(entry)))
			found.push(entry);
	return sortEntries(schema, found, query.sorts, ctx);
}

// --- groups and sums --------------------------------------------------------------------------------------------------

export interface DbGroup {
	/**
	 * Choice: the option id. Checkbox: "false" or "true". Date: "overdue", "today", "week" (the next 7 days) or "later".
	 * Page: the page id. Thing: "kind:id". Others: the text. Null: empty.
	 */
	key: string | null;
	/** The words for the heading; "" for a date bucket and for empty. */
	label: string;
	entries: DbEntry[];
}

/**
 * The entries in groups by one column, each group in the order given. Choices and ticks have all their groups, also empty
 * ones; the group of empty values is last and only there if it has entries. No groups for a column that is gone.
 */
export function groupEntries(
	schema: DbSchema,
	entries: readonly DbEntry[],
	ref: string,
	ctx: DbContext,
): DbGroup[] {
	const column = refColumn(schema, ref);
	if (!column) return [];
	const dayOf = dayCounter(ctx.timeZone);
	const today = dayOf(ctx.now);
	const groups = new Map<string, DbGroup>();
	const empty: DbGroup = { key: null, label: "", entries: [] };
	const group = (key: string, label: string): DbGroup => {
		let found = groups.get(key);
		if (!found) {
			found = { key, label, entries: [] };
			groups.set(key, found);
		}
		return found;
	};
	const fixed: [string, string][] | null =
		column.type === "choice" || column.type === "choices"
			? (column.options ?? []).map((o) => [o.id, o.name])
			: column.type === "checkbox"
				? [
						["false", "No"],
						["true", "Yes"],
					]
				: column.type === "date"
					? [
							["overdue", ""],
							["today", ""],
							["week", ""],
							["later", ""],
						]
					: null;
	for (const [key, label] of fixed ?? []) group(key, label);
	const keys = (entry: DbEntry): [string, string][] => {
		const value = rawValue(entry, column);
		switch (column.type) {
			case "checkbox":
				return [value === true ? ["true", "Yes"] : ["false", "No"]];
			case "choice":
			case "choices":
				return positions(column, value).map(
					(at) => fixed?.[at] as [string, string],
				);
			case "date": {
				const s = spanOf(value, dayOf);
				if (!s) return [];
				const late = s.timed ? s.end < ctx.now : s.last < today;
				return [
					[
						late
							? "overdue"
							: s.first <= today
								? "today"
								: s.first <= today + 7
									? "week"
									: "later",
						"",
					],
				];
			}
			case "page":
				return typeof value === "string"
					? [[value, ctx.pageTitle?.(value) ?? ""]]
					: [];
			case "thing": {
				const thing = DbThingValue.safeParse(value).data;
				return thing ? [[`${thing.kind}:${thing.id}`, thing.name]] : [];
			}
			default: {
				const text = cellText(entry, column, ctx);
				return text ? [[text, text]] : [];
			}
		}
	};
	for (const entry of entries) {
		const found = keys(entry);
		if (!found.length) empty.entries.push(entry);
		for (const [key, label] of found) group(key, label).entries.push(entry);
	}
	const list = [...groups.values()];
	if (!fixed) list.sort((a, b) => compareText(a.label, b.label));
	// Date buckets without entries say nothing.
	const shown =
		column.type === "date" ? list.filter((g) => g.entries.length) : list;
	return empty.entries.length ? [...shown, empty] : shown;
}

/**
 * The groups as a board shows them: by a choice column, the cards without a choice come first, and that group is there
 * also when it is empty, to drop a card into. A tick column has no such group.
 */
export function boardGroups(
	schema: DbSchema,
	groups: readonly DbGroup[],
	ref: string,
): DbGroup[] {
	const type = refColumn(schema, ref)?.type;
	if (type !== "choice" && type !== "choices") return [...groups];
	const empty = groups.find((g) => g.key === null);
	return [
		empty ?? { key: null, label: "", entries: [] },
		...groups.filter((g) => g !== empty),
	];
}

/**
 * What stands below a column: "count" (all entries shown), "filled", "empty", "sum" (numbers), "checked". Null for another
 * word or a column that is gone.
 */
export function sumColumn(
	schema: DbSchema,
	entries: readonly DbEntry[],
	ref: string,
	fn: string,
): number | null {
	const column = refColumn(schema, ref);
	if (!column) return null;
	const isFilled = (entry: DbEntry): boolean => {
		const value = rawValue(entry, column);
		if (column.type === "choice" || column.type === "choices")
			return positions(column, value).length > 0;
		return value !== undefined && value !== null;
	};
	switch (fn) {
		case "count":
			return entries.length;
		case "filled":
			return entries.filter(isFilled).length;
		case "empty":
			return entries.filter((e) => !isFilled(e)).length;
		case "checked":
			return entries.filter((e) => rawValue(e, column) === true).length;
		case "sum": {
			let sum = 0;
			for (const entry of entries) {
				const value = rawValue(entry, column);
				if (typeof value === "number") sum += value;
			}
			return sum;
		}
		default:
			return null;
	}
}

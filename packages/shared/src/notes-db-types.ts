import { z } from "zod";
import { PLAIN_TEXT } from "./desktop-prefs.js";
import { NoteId, NoteTitle } from "./notes.js";
import { NOTES_FILE_LIMITS, NoteFileId } from "./notes-files.js";

// Notes databases (specs/notes-upgrade.md section 1): the shapes of columns, views, roles, values and entries, the limits,
// and the checks that everything from outside goes through. Pure.

export const NOTES_DB_LIMITS = {
	/** Entries that are not deleted. */
	entries: 10_000,
	columns: 50,
	views: 20,
	options: 200,
	textChars: 20_000,
	linkChars: 2_000,
	nameChars: 100,
	/** One entry: the UTF-8 length of the JSON of its title and of the values of the columns the database has. */
	entryBytes: 64 * 1024,
	/** All entries with all their values, also deleted ones and values of deleted columns. */
	databaseBytes: 64 * 1024 * 1024,
	/** Files in one cell. */
	files: 20,
	conditions: 20,
	sorts: 5,
	/** Commands in one request. */
	commands: 1_000,
	/** JSON of the schema, its nesting depth and the number of values in one checked piece of JSON. */
	schemaBytes: 1024 * 1024,
	jsonDepth: 16,
	jsonNodes: 200_000,
} as const;

/** The id of an entry, column, view or option: like a note's, twelve lowercase letters and digits. */
export const NotesDbId = NoteId;

/** The column reference that means the title, which every entry has and which is no column of the schema. */
export const TITLE_COLUMN = "title";

export const NOTES_DB_COLUMN_TYPES = [
	"text",
	"number",
	"checkbox",
	"date",
	"choice",
	"choices",
	"link",
	"file",
	"page",
	"thing",
	"status",
	"reminder",
] as const;
export type KnownColumnType = (typeof NOTES_DB_COLUMN_TYPES)[number];

export const isKnownColumnType = (type: string): type is KnownColumnType =>
	(NOTES_DB_COLUMN_TYPES as readonly string[]).includes(type);

export const NOTES_DB_COLOURS = [
	"gray",
	"red",
	"orange",
	"yellow",
	"green",
	"blue",
	"purple",
	"pink",
] as const;
export const DbColour = z.enum(NOTES_DB_COLOURS);
export type DbColour = z.infer<typeof DbColour>;

export const THING_KINDS = [
	"machine",
	"stack",
	"container",
	"share",
	"backup",
	"server",
] as const;
export const ThingKind = z.enum(THING_KINDS);
export type ThingKind = z.infer<typeof ThingKind>;

export type JsonValue =
	null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * What is wrong with a piece of JSON from outside, or null: only plain objects, arrays, strings, finite numbers, booleans and
 * null; no `__proto__` key; limited depth, size and length of texts. Checked before any schema looks at it.
 */
export function jsonProblem(input: unknown): string | null {
	let nodes = 0;
	const walk = (value: unknown, depth: number): string | null => {
		if (++nodes > NOTES_DB_LIMITS.jsonNodes) return "Too much data";
		if (value === null || typeof value === "boolean") return null;
		if (typeof value === "number")
			return Number.isFinite(value) ? null : "Not a number";
		if (typeof value === "string")
			return value.length <= NOTES_DB_LIMITS.textChars
				? null
				: "A text is too long";
		if (typeof value !== "object") return "Not plain data";
		if (depth >= NOTES_DB_LIMITS.jsonDepth) return "Nested too deeply";
		if (Array.isArray(value)) {
			for (const item of value) {
				const problem = walk(item, depth + 1);
				if (problem) return problem;
			}
			return null;
		}
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return "Not plain data";
		for (const key of Object.keys(value)) {
			if (key === "__proto__" || key.length > 200) return "Not plain data";
			const problem = walk((value as Record<string, unknown>)[key], depth + 1);
			if (problem) return problem;
		}
		return null;
	};
	return walk(input, 0);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: every character of one byte, controls too
const MORE_BYTES = /[^\x00-\x7f]+/g;

/** The bytes a text takes as UTF-8. */
export function utf8Length(text: string): number {
	// Plain characters are a byte each, only the runs of others are looked at: a database has up to 64 MB to count.
	let bytes = text.length;
	for (const [run] of text.matchAll(MORE_BYTES))
		for (let i = 0; i < run.length; i++) {
			const code = run.charCodeAt(i);
			if (code < 0x800) bytes += 1;
			else if (
				code >= 0xd800 &&
				code < 0xdc00 &&
				(run.charCodeAt(i + 1) & 0xfc00) === 0xdc00
			) {
				// a pair: two units, four bytes
				bytes += 2;
				i++;
			} else bytes += 2;
		}
	return bytes;
}

const LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);
const BARE_DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}([/?#]\S*)?$/i;

/**
 * Where a link cell leads, or null when its text is no link: only http, https and mailto are links, and a bare domain
 * (`example.com/x`) counts as https. Everything that shows a link goes through here.
 */
export function linkHref(text: string): string | null {
	const value = text.trim();
	if (!value || !PLAIN_TEXT.test(value) || /\s/.test(value)) return null;
	const address = BARE_DOMAIN.test(value) ? `https://${value}` : value;
	if (!/^(https?:\/\/|mailto:)/i.test(address)) return null;
	try {
		const url = new URL(address);
		return LINK_SCHEMES.has(url.protocol) ? url.href : null;
	} catch {
		return null;
	}
}

const Name = z
	.string()
	.min(1, "Give it a name")
	.max(NOTES_DB_LIMITS.nameChars, "At most 100 characters")
	.regex(PLAIN_TEXT, "Use plain characters only");

export const DbOption = z.looseObject({
	id: NotesDbId,
	name: Name,
	colour: DbColour,
});
export type DbOption = z.infer<typeof DbOption>;

const uniqueIds = (items: readonly { id: string }[]): boolean =>
	new Set(items.map((i) => i.id)).size === items.length;

/**
 * One column. The type is any short word: a type of a later neod is kept with all it carries and shown as "Needs a newer
 * neod". `options` belong to choice and choices, `kinds` to thing (none: any), `from` to status (the thing columns it
 * reads, the first filled one wins: "Stack, else Machine").
 */
export const DbColumn = z
	.looseObject({
		id: NotesDbId,
		name: Name,
		type: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
		options: z.unknown().optional(),
		kinds: z.unknown().optional(),
		from: z.unknown().optional(),
	})
	.superRefine((column, context) => {
		const problem = (message: string) =>
			context.addIssue({ code: "custom", message });
		if (column.type === "choice" || column.type === "choices") {
			const options = z
				.array(DbOption)
				.max(NOTES_DB_LIMITS.options, "At most 200 choices")
				.safeParse(column.options);
			if (!options.success)
				problem(options.error.issues[0]?.message ?? "Bad choices");
			else if (!uniqueIds(options.data)) problem("The same choice twice");
		}
		if (column.type === "thing" && column.kinds !== undefined) {
			if (!z.array(ThingKind).max(20).safeParse(column.kinds).success)
				problem("Unknown kind of thing");
		}
		if (column.type === "status") {
			if (!z.array(NotesDbId).max(10).safeParse(column.from).success)
				problem("A status needs its columns");
		}
	});
export interface DbColumn {
	id: string;
	name: string;
	type: string;
	options?: DbOption[];
	kinds?: ThingKind[];
	from?: string[];
	[key: string]: unknown;
}

/** A column reference in a view: a column id or `title`. A reference to a column the database no longer has is ignored. */
const ColumnRef = z.union([NotesDbId, z.literal(TITLE_COLUMN)]);

export const DbCondition = z.looseObject({
	column: ColumnRef,
	/** See `filterEntries`; an operator that is not known or does not fit the column is ignored. */
	op: z.string().min(1).max(32),
	value: z.unknown().optional(),
});
export interface DbCondition {
	column: string;
	op: string;
	value?: unknown;
	[key: string]: unknown;
}

export const DbFilter = z.looseObject({
	match: z.enum(["all", "any"]),
	conditions: z.array(DbCondition).max(NOTES_DB_LIMITS.conditions),
});
export interface DbFilter {
	match: "all" | "any";
	conditions: DbCondition[];
	[key: string]: unknown;
}

export const DbSort = z.looseObject({
	column: ColumnRef,
	dir: z.enum(["asc", "desc"]),
});
export interface DbSort {
	column: string;
	dir: "asc" | "desc";
	[key: string]: unknown;
}

const byColumn = <T extends z.ZodType>(value: T) =>
	z.record(z.string().max(20), value);

/**
 * One saved view. `kind` is table, board, calendar or todo; another one is kept and shown as "Needs a newer neod". Board
 * groups by `groupBy`, calendar places by `dateBy`, the to-do list reads the roles.
 */
export const DbView = z.looseObject({
	id: NotesDbId,
	name: Name,
	kind: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
	filter: DbFilter.optional(),
	sorts: z.array(DbSort).max(NOTES_DB_LIMITS.sorts).optional(),
	groupBy: ColumnRef.optional(),
	/** Groups without entries are left out. */
	hideEmptyGroups: z.boolean().optional(),
	/** Keys of the groups that are folded away. */
	collapsed: z.array(z.string().max(200)).max(250).optional(),
	/** Columns not shown. */
	hidden: z.array(ColumnRef).max(60).optional(),
	/** Columns shown first, in this order; the others follow in the order of the schema. */
	order: z.array(ColumnRef).max(60).optional(),
	/** Pixels. */
	widths: byColumn(z.number().int().min(20).max(2000)).optional(),
	/** Below a column: count, filled, empty, sum, checked. */
	sums: byColumn(z.string().max(32)).optional(),
	dateBy: ColumnRef.optional(),
	period: z.enum(["month", "week"]).optional(),
	showDone: z.boolean().optional(),
});
export interface DbView {
	id: string;
	name: string;
	kind: string;
	filter?: DbFilter;
	sorts?: DbSort[];
	groupBy?: string;
	hideEmptyGroups?: boolean;
	collapsed?: string[];
	hidden?: string[];
	order?: string[];
	widths?: Record<string, number>;
	sums?: Record<string, string>;
	dateBy?: string;
	period?: "month" | "week";
	showDone?: boolean;
	[key: string]: unknown;
}

/** Which column means "done", "due" and "reminder". Done is a ticked checkbox, or the given option of a choice column. */
export const DbRoles = z.looseObject({
	done: z
		.looseObject({ column: NotesDbId, option: NotesDbId.optional() })
		.optional(),
	due: z.looseObject({ column: NotesDbId }).optional(),
	reminder: z.looseObject({ column: NotesDbId }).optional(),
});
export interface DbRoles {
	done?: { column: string; option?: string; [key: string]: unknown };
	due?: { column: string; [key: string]: unknown };
	reminder?: { column: string; [key: string]: unknown };
	[key: string]: unknown;
}

export interface DbSchema {
	/** The heading of the title column. */
	titleName: string;
	columns: DbColumn[];
	views: DbView[];
	roles: DbRoles;
	[key: string]: unknown;
}

export const DbSchema = z
	.looseObject({
		titleName: Name,
		columns: z
			.array(DbColumn)
			.max(NOTES_DB_LIMITS.columns, "At most 50 columns"),
		views: z.array(DbView).max(NOTES_DB_LIMITS.views, "At most 20 views"),
		roles: DbRoles,
	})
	.superRefine((schema, context) => {
		if (!uniqueIds(schema.columns) || !uniqueIds(schema.views))
			context.addIssue({ code: "custom", message: "The same id twice" });
	});

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Checks JSON from outside. The value given back is a copy of the input as it was (nothing dropped, nothing filled in), so
 * that what a later neod wrote is kept.
 */
export function parseJson<T>(schema: z.ZodType, input: unknown): Parsed<T> {
	const problem = jsonProblem(input);
	if (problem) return { ok: false, message: problem };
	const result = schema.safeParse(input);
	if (!result.success)
		return {
			ok: false,
			message: result.error.issues[0]?.message ?? "Not understood",
		};
	return { ok: true, value: structuredCopy(input) as T };
}

/** A copy of plain JSON. */
export function structuredCopy<T>(value: T): T {
	if (Array.isArray(value)) return value.map(structuredCopy) as T;
	if (value === null || typeof value !== "object") return value;
	const copy: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value))
		if (item !== undefined) copy[key] = structuredCopy(item);
	return copy as T;
}

export function parseDbSchema(input: unknown): Parsed<DbSchema> {
	const result = parseJson<DbSchema>(DbSchema, input);
	if (
		result.ok &&
		utf8Length(JSON.stringify(result.value)) > NOTES_DB_LIMITS.schemaBytes
	)
		return { ok: false, message: "The columns and views are too large" };
	return result;
}

/** A plain day, without a time: the same day in every time zone. */
export const DbDay = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/)
	.refine((day) => {
		const at = Date.parse(`${day}T00:00:00Z`);
		return !Number.isNaN(at) && new Date(at).toISOString().startsWith(day);
	}, "No such day");

/** An instant, epoch milliseconds, up to the year 9999. */
const Instant = z
	.number()
	.int()
	.min(-62_000_000_000_000)
	.max(253_000_000_000_000);

export const DbDateValue = z.union([
	z
		.strictObject({
			time: z.literal(false),
			start: DbDay,
			end: DbDay.optional(),
		})
		.refine(
			(d) => d.end === undefined || d.end >= d.start,
			"Ends before it starts",
		),
	z
		.strictObject({
			time: z.literal(true),
			start: Instant,
			end: Instant.optional(),
		})
		.refine(
			(d) => d.end === undefined || d.end >= d.start,
			"Ends before it starts",
		),
]);
export type DbDateValue =
	| { time: false; start: string; end?: string }
	| { time: true; start: number; end?: number };

/** When a reminder is sent: so many minutes before the due time, a day before it, or at a chosen instant. */
const DbRemind = z.union([
	z.looseObject({
		before: z.union([
			z.literal(0),
			z.literal(10),
			z.literal(60),
			z.literal("day"),
		]),
	}),
	z.looseObject({
		at: Instant,
		/** As a repeat's: the time of day that is wanted, kept over a night that does not have it. */
		time: z
			.string()
			.regex(/^([01]\d|2[0-3]):[0-5]\d$/)
			.optional(),
	}),
]);
export type DbRemind =
	| { before: 0 | 10 | 60 | "day" }
	| { at: number; time?: string };

export const DbRepeat = z.looseObject({
	every: z.enum(["day", "week", "month", "year"]),
	/** Weekdays of a weekly rule, 1 is Monday; none: the weekday of the due date. */
	days: z.array(z.number().int().min(1).max(7)).max(7).optional(),
	/** The day of the month that is wanted: a shorter month takes its last day. */
	day: z.number().int().min(1).max(31).optional(),
	/** From the due date, or from the day it was done. */
	from: z.enum(["due", "done"]),
	until: DbDay.optional(),
	/** The time of day that is wanted, kept while a night that does not have it moved the due time. */
	time: z
		.string()
		.regex(/^([01]\d|2[0-3]):[0-5]\d$/)
		.optional(),
});
export interface DbRepeat {
	every: "day" | "week" | "month" | "year";
	days?: number[];
	day?: number;
	from: "due" | "done";
	until?: string;
	time?: string;
}

/** The value of a cell of a reminder column. Parts it does not know are kept. */
export const DbReminderValue = z.looseObject({
	remind: DbRemind.optional(),
	repeat: DbRepeat.optional(),
});
export interface DbReminderValue {
	remind?: DbRemind;
	repeat?: DbRepeat;
}

export const DbFileRef = z.strictObject({
	fileId: NoteFileId,
	name: z.string().min(1).max(NOTES_FILE_LIMITS.maxNameLength),
});
export type DbFileRef = z.infer<typeof DbFileRef>;

/** A thing of neod with the name it had last, shown when it is gone or not visible from here. */
export const DbThingValue = z.strictObject({
	kind: ThingKind,
	id: z.string().min(1).max(200).regex(PLAIN_TEXT),
	name: z.string().min(1).max(200).regex(PLAIN_TEXT),
});
export type DbThingValue = z.infer<typeof DbThingValue>;

/** A position in the own order: see `orderBetween`. */
export const DbSortKey = z.string().regex(/^[0-9a-z]{0,199}[1-9a-z]$/);

/** A note's title, stored as it is: already without spaces around it. */
export const DbEntryTitle = z
	.string()
	.refine((t) => t === t.trim() && NoteTitle.safeParse(t).success, {
		message: "Give it a title of at most 200 plain characters",
	});

/**
 * One entry. `values` is by column id; an empty value is absent (also an unticked box). `pageId` is its note page, set by
 * the server. `deletedAt` not null: deleted, listed in the history. The time of the last change is the server's business.
 */
export const DbEntry = z.strictObject({
	id: NotesDbId,
	title: DbEntryTitle,
	values: z.record(NotesDbId, z.unknown()),
	sort: DbSortKey,
	createdAt: Instant,
	deletedAt: Instant.nullable(),
	pageId: NoteId.nullable(),
});
export interface DbEntry {
	id: string;
	title: string;
	values: Record<string, JsonValue>;
	sort: string;
	createdAt: number;
	deletedAt: number | null;
	pageId: string | null;
}

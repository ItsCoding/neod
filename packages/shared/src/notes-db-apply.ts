import { z } from "zod";
import { NoteTitle } from "./notes.js";
import { convertValue } from "./notes-db-convert.js";
import { EntryMap } from "./notes-db-map.js";
import {
	DbColumn,
	DbEntry,
	DbOption,
	DbSchema,
	DbSortKey,
	DbView,
	isKnownColumnType,
	type JsonValue,
	NOTES_DB_LIMITS,
	NotesDbId,
	type Parsed,
	parseDbSchema,
	parseJson,
	structuredCopy,
	TITLE_COLUMN,
	utf8Length,
} from "./notes-db-types.js";
import { checkValue } from "./notes-db-value.js";

// The commands of a database and what each does to it: `applyCommand(state, command)` gives the new state, the command that
// undoes it and what it touched. Server and web run this same function. Pure: no clock, no chance, the input stays as it is.

export interface DbStats {
	/** Entries that are not deleted. */
	live: number;
	/** All entries. */
	total: number;
	/** Sum of `entryBytes` of all entries. */
	bytes: number;
}

/**
 * A database as the commands see it. `entries` may hold only the entries a command needs (`entriesNeeded`); `stats` always
 * speaks of all of them.
 */
export interface DbState {
	schema: DbSchema;
	entries: EntryMap<DbEntry>;
	stats: DbStats;
	/** The server's zone, for the dates that a change of type writes as text. */
	timeZone?: string;
}

/** What one entry counts towards the size of its database. */
export const entryBytes = (entry: DbEntry): number =>
	utf8Length(JSON.stringify({ title: entry.title, values: entry.values }));

/** What one entry counts towards its own limit: only the columns the database has. */
export function shownEntryBytes(schema: DbSchema, entry: DbEntry): number {
	const values: Record<string, JsonValue> = {};
	for (const column of schema.columns) {
		const value = entry.values[column.id];
		if (value !== undefined) values[column.id] = value;
	}
	return entryBytes({ ...entry, values });
}

/** A state from a schema and entries; `stats` is for a caller that loads only part of them. */
export function dbState(
	schema: DbSchema,
	entries: readonly DbEntry[],
	stats?: DbStats,
): DbState {
	const map = EntryMap.from(entries);
	if (stats) return { schema, entries: map, stats };
	let live = 0;
	let bytes = 0;
	for (const entry of map.values()) {
		if (entry.deletedAt === null) live++;
		bytes += entryBytes(entry);
	}
	return { schema, entries: map, stats: { live, total: map.size, bytes } };
}

// --- the commands -----------------------------------------------------------------------------------------------------

const entryId = NotesDbId;
const column = NotesDbId;
const columnOrTitle = z.union([NotesDbId, z.literal(TITLE_COLUMN)]);
const index = z.number().int().nonnegative();
const at = z.number().int().nonnegative();
const asWas = z.boolean().optional();
const anything = z.unknown().optional();
const Role = z.enum(["done", "due", "reminder"]);

const command = <T extends string, S extends z.ZodRawShape>(op: T, shape: S) =>
	z.strictObject({ op: z.literal(op), ...shape });

export const DbCommandSchema = z.discriminatedUnion("op", [
	command("entry.add", { entry: DbEntry, asWas }),
	command("entry.set", {
		entry: entryId,
		column: columnOrTitle,
		value: z.unknown(),
		expect: anything,
		asWas,
	}),
	command("entry.move", {
		entry: entryId,
		sort: DbSortKey,
		expect: DbSortKey.optional(),
	}),
	command("entry.delete", { entry: entryId, at }),
	command("entry.restore", { entry: entryId, expect: at.optional() }),
	command("entry.purge", { entry: entryId, expect: DbEntry.optional() }),
	command("column.add", { column: DbColumn, index: index.optional(), asWas }),
	command("column.rename", {
		column: columnOrTitle,
		name: z.string(),
		expect: z.string().optional(),
	}),
	command("column.change", {
		column,
		def: DbColumn,
		expect: DbColumn.optional(),
	}),
	command("column.delete", { column, expect: DbColumn.optional() }),
	command("column.move", { column, index, expect: index.optional() }),
	command("column.changeType", {
		column,
		to: DbColumn,
		// Deleted entries have no limit, so neither has this but the one of every piece of JSON from outside.
		leaveEmpty: z.array(entryId).max(NOTES_DB_LIMITS.jsonNodes).optional(),
	}),
	command("column.revertType", { column, to: DbColumn, expect: DbColumn }),
	command("option.add", { column, option: DbOption, index: index.optional() }),
	command("option.change", {
		column,
		option: DbOption,
		expect: DbOption.optional(),
	}),
	command("option.delete", {
		column,
		option: NotesDbId,
		expect: DbOption.optional(),
	}),
	command("option.move", {
		column,
		option: NotesDbId,
		index,
		expect: index.optional(),
	}),
	command("view.add", { view: DbView, index: index.optional() }),
	command("view.change", {
		view: NotesDbId,
		/** The keys to change; null takes a key away. */
		patch: z.record(z.string().max(40), z.unknown()),
		expect: z.record(z.string().max(40), z.unknown()).optional(),
	}),
	command("view.delete", { view: NotesDbId, expect: DbView.optional() }),
	command("view.move", { view: NotesDbId, index, expect: index.optional() }),
	command("role.set", { role: Role, value: z.unknown(), expect: anything }),
	command("schema.restore", { schema: DbSchema, expect: DbSchema.optional() }),
]);

type Expected<T> = { expect?: T };
export type DbCommand =
	| { op: "entry.add"; entry: DbEntry; asWas?: boolean }
	| ({
			op: "entry.set";
			entry: string;
			column: string;
			value: unknown;
			asWas?: boolean;
	  } & Expected<unknown>)
	| ({ op: "entry.move"; entry: string; sort: string } & Expected<string>)
	| { op: "entry.delete"; entry: string; at: number }
	| ({ op: "entry.restore"; entry: string } & Expected<number>)
	| ({ op: "entry.purge"; entry: string } & Expected<DbEntry>)
	| { op: "column.add"; column: DbColumn; index?: number; asWas?: boolean }
	| ({ op: "column.rename"; column: string; name: string } & Expected<string>)
	| ({
			op: "column.change";
			column: string;
			def: DbColumn;
	  } & Expected<DbColumn>)
	| ({ op: "column.delete"; column: string } & Expected<DbColumn>)
	| ({ op: "column.move"; column: string; index: number } & Expected<number>)
	| {
			op: "column.changeType";
			column: string;
			to: DbColumn;
			leaveEmpty?: string[];
	  }
	| { op: "column.revertType"; column: string; to: DbColumn; expect: DbColumn }
	| { op: "option.add"; column: string; option: DbOption; index?: number }
	| ({
			op: "option.change";
			column: string;
			option: DbOption;
	  } & Expected<DbOption>)
	| ({
			op: "option.delete";
			column: string;
			option: string;
	  } & Expected<DbOption>)
	| ({
			op: "option.move";
			column: string;
			option: string;
			index: number;
	  } & Expected<number>)
	| { op: "view.add"; view: DbView; index?: number }
	| ({
			op: "view.change";
			view: string;
			patch: Record<string, unknown>;
	  } & Expected<Record<string, unknown>>)
	| ({ op: "view.delete"; view: string } & Expected<DbView>)
	| ({ op: "view.move"; view: string; index: number } & Expected<number>)
	| ({
			op: "role.set";
			role: "done" | "due" | "reminder";
			value: unknown;
	  } & Expected<unknown>)
	| ({ op: "schema.restore"; schema: DbSchema } & Expected<DbSchema>);

/** Commands from outside: checked, and copied as they were. */
export function parseDbCommands(input: unknown): Parsed<DbCommand[]> {
	return parseJson<DbCommand[]>(
		z.array(DbCommandSchema).max(NOTES_DB_LIMITS.commands),
		input,
	);
}

/** The entries the server has to load for these commands; "all" for a change of type. */
export function entriesNeeded(
	commands: readonly DbCommand[],
): string[] | "all" {
	const ids = new Set<string>();
	for (const c of commands) {
		if (c.op === "column.changeType" || c.op === "column.revertType")
			return "all";
		if (c.op === "entry.add") ids.add(c.entry.id);
		else if (c.op.startsWith("entry.")) ids.add((c as { entry: string }).entry);
	}
	return [...ids];
}

// --- applying ---------------------------------------------------------------------------------------------------------

/**
 * Why a command was refused. `gone`: what it works on is not there any more; `exists`: already so; `changed`: an undo found
 * something else than it expected; `limit`; `invalid`.
 */
export type DbRefusalCode = "gone" | "exists" | "changed" | "limit" | "invalid";

export interface DbFieldChange {
	entry: string;
	/** A column id, "title", "sort", "deleted" or "entry" (added or removed for good). */
	field: string;
	before: JsonValue;
	after: JsonValue;
}

export interface DbTouched {
	/** Ids of the entries that are now different or gone. */
	entries: string[];
	/** The columns, views or roles are different. */
	schema: boolean;
	/** For the list of changes of an entry. A change of type lists none. */
	changes: DbFieldChange[];
}

export type DbRefusal = { ok: false; code: DbRefusalCode; message: string };
export type DbApplied = {
	ok: true;
	state: DbState;
	inverse: DbCommand;
	touched: DbTouched;
};
export type DbApplyResult = DbApplied | DbRefusal;

class Refused extends Error {
	constructor(
		readonly code: DbRefusalCode,
		message: string,
	) {
		super(message);
	}
}

const refuse = (code: DbRefusalCode, message: string): never => {
	throw new Refused(code, message);
};

const CHANGED =
	"Another device changed this meanwhile, so it was left as it is.";
const HAS_PAGE =
	"This entry has a page now, so it was left. Delete the entry to remove it.";

/** The same JSON, whatever the order of the keys. */
export function sameJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (
		a === null ||
		b === null ||
		typeof a !== "object" ||
		typeof b !== "object" ||
		Array.isArray(a) !== Array.isArray(b)
	)
		return false;
	const one = a as Record<string, unknown>;
	const two = b as Record<string, unknown>;
	const keys = Object.keys(one).filter((k) => one[k] !== undefined);
	return (
		keys.length ===
			Object.keys(two).filter((k) => two[k] !== undefined).length &&
		keys.every((k) => Object.hasOwn(two, k) && sameJson(one[k], two[k]))
	);
}

const expectSame = (expected: unknown, actual: unknown): void => {
	if (expected !== undefined && !sameJson(expected, actual))
		refuse("changed", CHANGED);
};

const checked = <T>(schema: z.ZodType, value: unknown): T => {
	const result = parseJson<T>(schema, value);
	return result.ok ? result.value : refuse("invalid", result.message);
};

const entryOf = (state: DbState, id: string): DbEntry =>
	state.entries.get(id) ?? refuse("gone", "This entry is not there any more.");

const liveEntry = (state: DbState, id: string): DbEntry => {
	const entry = entryOf(state, id);
	return entry.deletedAt === null
		? entry
		: refuse("gone", "This entry was deleted.");
};

const columnAt = (schema: DbSchema, id: string): [DbColumn, number] => {
	const i = schema.columns.findIndex((c) => c.id === id);
	const found = schema.columns[i];
	return found ? [found, i] : refuse("gone", "This column was deleted.");
};

const viewAt = (schema: DbSchema, id: string): [DbView, number] => {
	const i = schema.views.findIndex((v) => v.id === id);
	const found = schema.views[i];
	return found ? [found, i] : refuse("gone", "This view was deleted.");
};

const roomForEntry = (stats: DbStats): void => {
	if (stats.live >= NOTES_DB_LIMITS.entries)
		refuse("limit", "A database has at most 10,000 entries.");
};

const roomForBytes = (before: number, after: number): void => {
	if (after > NOTES_DB_LIMITS.databaseBytes && after > before)
		refuse("limit", "This database is full (64 MB).");
};

const insert = <T>(items: readonly T[], i: number, item: T): T[] => {
	const next = items.slice();
	next.splice(i, 0, item);
	return next;
};
const without = <T>(items: readonly T[], i: number): T[] =>
	items.filter((_, n) => n !== i);
const replace = <T>(items: readonly T[], i: number, item: T): T[] =>
	items.map((old, n) => (n === i ? item : old));
const moved = <T>(items: readonly T[], from: number, to: number): T[] =>
	insert(without(items, from), to, items[from] as T);

/** Puts one entry in or takes it out, and keeps the totals right. */
function withEntry(
	state: DbState,
	id: string,
	next: DbEntry | undefined,
): DbState {
	const old = state.entries.get(id);
	const live = (e: DbEntry | undefined) => (e && e.deletedAt === null ? 1 : 0);
	const size = (e: DbEntry | undefined) => (e ? entryBytes(e) : 0);
	const bytes = state.stats.bytes - size(old) + size(next);
	roomForBytes(state.stats.bytes, bytes);
	if (next) {
		const own = shownEntryBytes(state.schema, next);
		if (
			own > NOTES_DB_LIMITS.entryBytes &&
			own > (old ? shownEntryBytes(state.schema, old) : 0)
		)
			refuse("limit", "This entry is full (64 KB).");
	}
	return {
		...state,
		entries: next ? state.entries.set(next) : state.entries.delete(id),
		stats: {
			live: state.stats.live - live(old) + live(next),
			total: state.stats.total - (old ? 1 : 0) + (next ? 1 : 0),
			bytes,
		},
	};
}

const entryResult = (
	state: DbState,
	change: DbFieldChange,
	inverse: DbCommand,
): DbApplied => ({
	ok: true,
	state,
	inverse,
	touched: { entries: [change.entry], schema: false, changes: [change] },
});

function schemaResult(
	state: DbState,
	schema: DbSchema,
	inverse: DbCommand,
): DbApplied {
	if (schema.columns.length > NOTES_DB_LIMITS.columns)
		refuse("limit", "A database has at most 50 columns.");
	if (schema.views.length > NOTES_DB_LIMITS.views)
		refuse("limit", "A database has at most 20 views.");
	if (utf8Length(JSON.stringify(schema)) > NOTES_DB_LIMITS.schemaBytes)
		refuse("limit", "The columns and views are too large.");
	return {
		ok: true,
		state: { ...state, schema },
		inverse,
		touched: { entries: [], schema: true, changes: [] },
	};
}

/** Puts another column id wherever views, roles and status columns name one. */
function renameRefs(schema: DbSchema, from: string, to: string): DbSchema {
	const id = (ref: string) => (ref === from ? to : ref);
	const keys = <T>(record: Record<string, T>): Record<string, T> =>
		Object.fromEntries(
			Object.entries(record).map(([key, value]) => [id(key), value]),
		);
	const views = schema.views.map((view) => {
		const next: DbView = { ...view };
		if (view.groupBy !== undefined) next.groupBy = id(view.groupBy);
		if (view.dateBy !== undefined) next.dateBy = id(view.dateBy);
		if (view.hidden) next.hidden = view.hidden.map(id);
		if (view.order) next.order = view.order.map(id);
		if (view.widths) next.widths = keys(view.widths);
		if (view.sums) next.sums = keys(view.sums);
		if (view.sorts)
			next.sorts = view.sorts.map((s) => ({ ...s, column: id(s.column) }));
		if (view.filter)
			next.filter = {
				...view.filter,
				conditions: view.filter.conditions.map((c) => ({
					...c,
					column: id(c.column),
				})),
			};
		return next;
	});
	const roles = { ...schema.roles };
	for (const role of ["done", "due", "reminder"] as const) {
		const value = roles[role];
		if (value?.column === from) roles[role] = { ...value, column: to };
	}
	const columns = schema.columns.map((c) =>
		c.type === "status" && c.from ? { ...c, from: c.from.map(id) } : c,
	);
	return { ...schema, columns, views, roles };
}

/** The conversion of every old value, and what that does to the entries. */
function retype(
	state: DbState,
	from: DbColumn,
	to: DbColumn,
	change: (entry: DbEntry, converted: JsonValue) => DbEntry | undefined,
): { state: DbState; entries: string[] } {
	if (state.entries.size < state.stats.total)
		refuse("invalid", "A change of type needs all entries.");
	const changed: DbEntry[] = [];
	for (const entry of state.entries.values()) {
		const old = entry.values[from.id];
		if (old === undefined) continue;
		const converted = convertValue(from, to, old, state.timeZone).value;
		if (converted === undefined) continue;
		const next = change(entry, converted);
		if (next) changed.push(next);
	}
	// One new map for all of them, not one per entry.
	const all = new Map<string, DbEntry>();
	for (const entry of state.entries.values()) all.set(entry.id, entry);
	let bytes = state.stats.bytes;
	for (const entry of changed) {
		bytes += entryBytes(entry) - entryBytes(all.get(entry.id) as DbEntry);
		all.set(entry.id, entry);
	}
	roomForBytes(state.stats.bytes, bytes);
	return {
		state: {
			...state,
			entries: EntryMap.from(all.values()),
			stats: { ...state.stats, bytes },
		},
		entries: changed.map((e) => e.id).sort(),
	};
}

const typeAllowed = (def: DbColumn): void => {
	if (!isKnownColumnType(def.type))
		refuse("invalid", "This column needs a newer neod.");
};

function run(state: DbState, c: DbCommand): DbApplied {
	const { schema } = state;
	switch (c.op) {
		case "entry.add": {
			const given =
				typeof c.entry.title === "string"
					? { ...c.entry, title: c.entry.title.trim() }
					: c.entry;
			const entry = checked<DbEntry>(DbEntry, given);
			if (state.entries.has(entry.id))
				refuse("exists", "This entry is already there.");
			if (entry.deletedAt === null) roomForEntry(state.stats);
			if (!c.asWas) {
				for (const [id, value] of Object.entries(entry.values)) {
					const [col] = columnAt(schema, id);
					const result = checkValue(col, value);
					if (!result.ok) refuse(result.code, result.message);
					else if (result.value === undefined) delete entry.values[id];
					else entry.values[id] = result.value;
				}
			}
			return entryResult(
				withEntry(state, entry.id, entry),
				{ entry: entry.id, field: "entry", before: null, after: true },
				{ op: "entry.purge", entry: entry.id, expect: entry },
			);
		}
		case "entry.purge": {
			const entry = entryOf(state, c.entry);
			// Without an expectation only what was deleted before goes for good.
			if (c.expect === undefined && entry.deletedAt === null)
				refuse("invalid", "Delete the entry first.");
			// A page made since is the only difference: nobody else need have done that.
			if (
				c.expect?.pageId === null &&
				entry.pageId !== null &&
				sameJson({ ...c.expect, pageId: entry.pageId }, entry)
			)
				refuse("changed", HAS_PAGE);
			expectSame(c.expect, entry);
			return entryResult(
				withEntry(state, entry.id, undefined),
				{ entry: entry.id, field: "entry", before: true, after: null },
				{ op: "entry.add", entry, asWas: true },
			);
		}
		case "entry.set": {
			const entry = liveEntry(state, c.entry);
			const isTitle = c.column === TITLE_COLUMN;
			const col = isTitle ? null : columnAt(schema, c.column)[0];
			const before = col ? (entry.values[col.id] ?? null) : entry.title;
			expectSame(c.expect, before);
			let next: DbEntry;
			let after: JsonValue;
			// Whether putting the old value back would need the leave to name a choice that is gone.
			let dangling = false;
			if (!col) {
				const title = NoteTitle.safeParse(c.value);
				after = title.success
					? title.data
					: refuse("invalid", title.error.issues[0]?.message ?? "Bad title");
				next = { ...entry, title: after as string };
			} else {
				const problem = parseJson<JsonValue>(z.unknown(), c.value ?? null);
				if (!problem.ok) refuse("invalid", problem.message);
				const result = checkValue(col, c.value, c.asWas);
				if (!result.ok) return refuse(result.code, result.message);
				const values = { ...entry.values };
				if (result.value === undefined) delete values[col.id];
				else values[col.id] = result.value;
				after = result.value ?? null;
				next = { ...entry, values };
				const back = checkValue(col, before);
				dangling = !back.ok || !sameJson(back.value ?? null, before);
			}
			const inverse: DbCommand = {
				op: "entry.set",
				entry: entry.id,
				column: c.column,
				value: before,
				expect: after,
			};
			if (dangling) inverse.asWas = true;
			return entryResult(
				withEntry(state, entry.id, next),
				{ entry: entry.id, field: c.column, before, after },
				inverse,
			);
		}
		case "entry.move": {
			const entry = liveEntry(state, c.entry);
			expectSame(c.expect, entry.sort);
			const sort = checked<string>(DbSortKey, c.sort);
			return entryResult(
				withEntry(state, entry.id, { ...entry, sort }),
				{ entry: entry.id, field: "sort", before: entry.sort, after: sort },
				{ op: "entry.move", entry: entry.id, sort: entry.sort, expect: sort },
			);
		}
		case "entry.delete": {
			const entry = liveEntry(state, c.entry);
			const when = checked<number>(at, c.at);
			return entryResult(
				withEntry(state, entry.id, { ...entry, deletedAt: when }),
				{ entry: entry.id, field: "deleted", before: null, after: when },
				{ op: "entry.restore", entry: entry.id, expect: when },
			);
		}
		case "entry.restore": {
			const entry = entryOf(state, c.entry);
			const when = entry.deletedAt;
			if (when === null) return refuse("exists", "This entry is not deleted.");
			expectSame(c.expect, when);
			roomForEntry(state.stats);
			return entryResult(
				withEntry(state, entry.id, { ...entry, deletedAt: null }),
				{ entry: entry.id, field: "deleted", before: when, after: null },
				{ op: "entry.delete", entry: entry.id, at: when },
			);
		}
		case "column.add": {
			const def = checked<DbColumn>(DbColumn, c.column);
			if (!c.asWas) typeAllowed(def);
			if (schema.columns.some((x) => x.id === def.id))
				refuse("exists", "This column is already there.");
			const i = Math.min(
				c.index ?? schema.columns.length,
				schema.columns.length,
			);
			return schemaResult(
				state,
				{ ...schema, columns: insert(schema.columns, i, def) },
				{ op: "column.delete", column: def.id, expect: def },
			);
		}
		case "column.delete": {
			const [def, i] = columnAt(schema, c.column);
			expectSame(c.expect, def);
			// The values stay in the entries, and views and roles keep naming the column: everything that reads them skips
			// a column that is not there, and putting it back brings all of it back.
			return schemaResult(
				state,
				{ ...schema, columns: without(schema.columns, i) },
				{ op: "column.add", column: def, index: i, asWas: true },
			);
		}
		case "column.rename": {
			if (c.column === TITLE_COLUMN) {
				expectSame(c.expect, schema.titleName);
				const titleName = checked<string>(DbColumn.shape.name, c.name);
				return schemaResult(
					state,
					{ ...schema, titleName },
					{
						op: "column.rename",
						column: c.column,
						name: schema.titleName,
						expect: titleName,
					},
				);
			}
			const [def, i] = columnAt(schema, c.column);
			expectSame(c.expect, def.name);
			const name = checked<string>(DbColumn.shape.name, c.name);
			return schemaResult(
				state,
				{ ...schema, columns: replace(schema.columns, i, { ...def, name }) },
				{ op: "column.rename", column: def.id, name: def.name, expect: name },
			);
		}
		case "column.change": {
			const [def, i] = columnAt(schema, c.column);
			expectSame(c.expect, def);
			const next = checked<DbColumn>(DbColumn, c.def);
			typeAllowed(next);
			if (next.id !== def.id || next.type !== def.type)
				refuse("invalid", "A new type needs a change of type.");
			return schemaResult(
				state,
				{ ...schema, columns: replace(schema.columns, i, next) },
				{ op: "column.change", column: def.id, def, expect: next },
			);
		}
		case "column.move": {
			const [def, i] = columnAt(schema, c.column);
			expectSame(c.expect, i);
			const to = Math.min(c.index, schema.columns.length - 1);
			return schemaResult(
				state,
				{ ...schema, columns: moved(schema.columns, i, to) },
				{ op: "column.move", column: def.id, index: i, expect: to },
			);
		}
		case "column.changeType": {
			const [def, i] = columnAt(schema, c.column);
			const to = checked<DbColumn>(DbColumn, c.to);
			typeAllowed(def);
			typeAllowed(to);
			if (schema.columns.some((x) => x.id === to.id))
				refuse("exists", "This column is already there.");
			const skip = new Set(c.leaveEmpty);
			const values = retype(state, def, to, (entry, converted) =>
				entry.values[to.id] !== undefined || skip.has(entry.id)
					? undefined
					: { ...entry, values: { ...entry.values, [to.id]: converted } },
			);
			const renamed = renameRefs(schema, def.id, to.id);
			const columns = replace(renamed.columns, i, to);
			const result = schemaResult(
				values.state,
				{ ...renamed, columns },
				{ op: "column.revertType", column: to.id, to: def, expect: to },
			);
			result.touched.entries = values.entries;
			return result;
		}
		case "column.revertType": {
			const [def, i] = columnAt(schema, c.column);
			expectSame(c.expect, def);
			const old = checked<DbColumn>(DbColumn, c.to);
			typeAllowed(old);
			if (schema.columns.some((x) => x.id === old.id))
				refuse("exists", "This column is already there.");
			const leaveEmpty: string[] = [];
			// What only says the same as the old value goes; what was typed since stays under the new id.
			const values = retype(state, old, def, (entry, converted) => {
				const now = entry.values[def.id];
				if (now === undefined) leaveEmpty.push(entry.id);
				if (now === undefined || !sameJson(now, converted)) return undefined;
				const next = { ...entry.values };
				delete next[def.id];
				return { ...entry, values: next };
			});
			const renamed = renameRefs(schema, def.id, old.id);
			const inverse: DbCommand = {
				op: "column.changeType",
				column: old.id,
				to: def,
			};
			if (leaveEmpty.length) inverse.leaveEmpty = leaveEmpty.sort();
			const result = schemaResult(
				values.state,
				{ ...renamed, columns: replace(renamed.columns, i, old) },
				inverse,
			);
			result.touched.entries = values.entries;
			return result;
		}
		case "option.add":
		case "option.change":
		case "option.delete":
		case "option.move":
			return runOption(state, c);
		case "view.add": {
			const view = checked<DbView>(DbView, c.view);
			if (schema.views.some((v) => v.id === view.id))
				refuse("exists", "This view is already there.");
			const i = Math.min(c.index ?? schema.views.length, schema.views.length);
			return schemaResult(
				state,
				{ ...schema, views: insert(schema.views, i, view) },
				{ op: "view.delete", view: view.id, expect: view },
			);
		}
		case "view.delete": {
			const [view, i] = viewAt(schema, c.view);
			expectSame(c.expect, view);
			return schemaResult(
				state,
				{ ...schema, views: without(schema.views, i) },
				{ op: "view.add", view, index: i },
			);
		}
		case "view.change": {
			const [view, i] = viewAt(schema, c.view);
			const next: Record<string, unknown> = { ...view };
			const patch: Record<string, unknown> = {};
			const before: Record<string, unknown> = {};
			const wanted = checked<Record<string, unknown>>(
				z.record(z.string().max(40), z.unknown()),
				c.patch,
			);
			for (const [key, value] of Object.entries(wanted)) {
				if (key === "id") refuse("invalid", "A view keeps its id.");
				const old = Object.hasOwn(view, key) ? view[key] : null;
				if (c.expect && Object.hasOwn(c.expect, key))
					expectSame(c.expect[key], old);
				before[key] = old;
				patch[key] = value;
				if (value === null) delete next[key];
				else next[key] = value;
			}
			const changed = checked<DbView>(DbView, next);
			return schemaResult(
				state,
				{ ...schema, views: replace(schema.views, i, changed) },
				{ op: "view.change", view: view.id, patch: before, expect: patch },
			);
		}
		case "view.move": {
			const [view, i] = viewAt(schema, c.view);
			expectSame(c.expect, i);
			const to = Math.min(c.index, schema.views.length - 1);
			return schemaResult(
				state,
				{ ...schema, views: moved(schema.views, i, to) },
				{ op: "view.move", view: view.id, index: i, expect: to },
			);
		}
		case "role.set": {
			if (!["done", "due", "reminder"].includes(c.role))
				refuse("invalid", "Unknown role.");
			const before = schema.roles[c.role] ?? null;
			expectSame(c.expect, before);
			const value = c.value ?? null;
			const roles: Record<string, unknown> = { ...schema.roles };
			if (value === null) delete roles[c.role];
			else {
				// Naming a column that is gone is refused, except when an undo puts back what was there.
				const id = (value as { column?: unknown }).column;
				if (c.expect === undefined && typeof id === "string")
					columnAt(schema, id);
				roles[c.role] = value;
			}
			const next = checked<DbSchema>(DbSchema, { ...schema, roles });
			return schemaResult(state, next, {
				op: "role.set",
				role: c.role,
				value: before,
				expect: value,
			});
		}
		case "schema.restore": {
			expectSame(c.expect, schema);
			const parsed = parseDbSchema(c.schema);
			const next = parsed.ok ? parsed.value : refuse("invalid", parsed.message);
			return schemaResult(state, next, {
				op: "schema.restore",
				schema,
				expect: next,
			});
		}
		default:
			return refuse("invalid", "Unknown command.");
	}
}

function runOption(
	state: DbState,
	c: Extract<DbCommand, { op: `option.${string}` }>,
): DbApplied {
	const { schema } = state;
	const [def, i] = columnAt(schema, c.column);
	if (def.type !== "choice" && def.type !== "choices")
		refuse("invalid", "This column has no choices.");
	const options = def.options ?? [];
	const done = (next: DbOption[], inverse: DbCommand) => {
		const changed = checked<DbColumn>(DbColumn, { ...def, options: next });
		return schemaResult(
			state,
			{ ...schema, columns: replace(schema.columns, i, changed) },
			inverse,
		);
	};
	const find = (id: string): [DbOption, number] => {
		const n = options.findIndex((o) => o.id === id);
		const found = options[n];
		return found ? [found, n] : refuse("gone", "This choice was deleted.");
	};
	switch (c.op) {
		case "option.add": {
			const option = checked<DbOption>(DbOption, c.option);
			if (options.some((o) => o.id === option.id))
				refuse("exists", "This choice is already there.");
			if (options.length >= NOTES_DB_LIMITS.options)
				refuse("limit", "A column has at most 200 choices.");
			const n = Math.min(c.index ?? options.length, options.length);
			return done(insert(options, n, option), {
				op: "option.delete",
				column: def.id,
				option: option.id,
				expect: option,
			});
		}
		case "option.change": {
			const option = checked<DbOption>(DbOption, c.option);
			const [old, n] = find(option.id);
			expectSame(c.expect, old);
			return done(replace(options, n, option), {
				op: "option.change",
				column: def.id,
				option: old,
				expect: option,
			});
		}
		case "option.delete": {
			// The entries keep naming it, so that putting it back brings their values back.
			const [old, n] = find(c.option);
			expectSame(c.expect, old);
			return done(without(options, n), {
				op: "option.add",
				column: def.id,
				option: old,
				index: n,
			});
		}
		case "option.move": {
			const [old, n] = find(c.option);
			expectSame(c.expect, n);
			const to = Math.min(c.index, options.length - 1);
			return done(moved(options, n, to), {
				op: "option.move",
				column: def.id,
				option: old.id,
				index: n,
				expect: to,
			});
		}
	}
}

/** One command. The state given back shares what did not change with the one given; neither is ever changed. */
export function applyCommand(
	state: DbState,
	command: DbCommand,
): DbApplyResult {
	try {
		const result = run(state, command);
		return { ...result, inverse: structuredCopy(result.inverse) };
	} catch (error) {
		if (error instanceof Refused)
			return { ok: false, code: error.code, message: error.message };
		throw error;
	}
}

export interface DbSkipped {
	/** Position of the command in the list. */
	index: number;
	code: DbRefusalCode;
	message: string;
}

export type DbApplyAllResult =
	| {
			ok: true;
			state: DbState;
			/** To undo: apply these in this order (last change first), with `undo`. */
			inverses: DbCommand[];
			touched: DbTouched;
			/** Only with `undo`: what was left alone. */
			skipped: DbSkipped[];
	  }
	| (DbRefusal & { index: number });

/**
 * Several commands, all or none. With `undo`, a command whose target another device changed or removed since is left out and
 * listed, and the others are done.
 */
export function applyAll(
	state: DbState,
	commands: readonly DbCommand[],
	options: { undo?: boolean } = {},
): DbApplyAllResult {
	let current = state;
	const inverses: DbCommand[] = [];
	const skipped: DbSkipped[] = [];
	const entries = new Set<string>();
	const changes: DbFieldChange[] = [];
	let schema = false;
	for (const [i, c] of commands.entries()) {
		const result = applyCommand(current, c);
		if (!result.ok) {
			const { code, message } = result;
			if (options.undo && code !== "limit" && code !== "invalid") {
				skipped.push({ index: i, code, message });
				continue;
			}
			return { ...result, index: i };
		}
		current = result.state;
		inverses.unshift(result.inverse);
		for (const id of result.touched.entries) entries.add(id);
		changes.push(...result.touched.changes);
		schema ||= result.touched.schema;
	}
	return {
		ok: true,
		state: current,
		inverses,
		touched: { entries: [...entries], schema, changes },
		skipped,
	};
}

// The pure parts of a board: its column, which card stands in which group, what neod counted, and the commands of a drop.
import {
	type DbColumn,
	type DbCommand,
	type DbContext,
	type DbEntry,
	type DbFilter,
	type DbOption,
	type DbSchema,
	type DbSort,
	type DbView,
	type JsonValue,
	orderBetween,
	sortEntries,
} from "@neo/shared";
import { prefill } from "../query";

/** A group is named by a choice's id, "true" or "false" of a tick, or null for "no choice". */
export type BoardKey = string | null;

/** One group as neod last told it. */
export type BoardGroupRead = {
	key: BoardKey;
	/** All entries of the group, also those not read. */
	count: number;
	/** The cursor for more of it. */
	next: string | null;
	/** The entries read as part of this group. */
	ids: ReadonlySet<string>;
};

export type BoardRead = {
	/** The column it was grouped by. */
	column: string;
	groups: BoardGroupRead[];
	/** The groups every entry that was read stood in then: what changed since is counted from this. */
	keys: ReadonlyMap<string, readonly BoardKey[]>;
};

export const groupable = (column: DbColumn): boolean =>
	column.type === "choice" ||
	column.type === "choices" ||
	column.type === "checkbox";

export type BoardColumn =
	| { column: DbColumn; problem?: undefined }
	| { column?: DbColumn; problem: "none" | "gone" | "type" };

export function boardColumn(
	schema: DbSchema,
	view: DbView | undefined,
): BoardColumn {
	if (!view?.groupBy) return { problem: "none" };
	const column = schema.columns.find((c) => c.id === view.groupBy);
	if (!column) return { problem: "gone" };
	return groupable(column) ? { column } : { column, problem: "type" };
}

const chosen = (column: DbColumn, value: unknown): string[] =>
	(Array.isArray(value) ? value : [value]).filter((id): id is string =>
		Boolean(column.options?.some((o) => o.id === id)),
	);

export function groupKeys(column: DbColumn, entry: DbEntry): BoardKey[] {
	const value = entry.values[column.id];
	if (column.type === "checkbox") return [value === true ? "true" : "false"];
	const found = chosen(column, value);
	return found.length ? found : [null];
}

export function groupName(column: DbColumn, key: BoardKey): string {
	if (column.type === "checkbox")
		return key === "true" ? column.name : `No ${column.name}`;
	return column.options?.find((o) => o.id === key)?.name ?? `No ${column.name}`;
}

export type BoardGroup = {
	key: BoardKey;
	name: string;
	colour: DbOption["colour"] | null;
	count: number;
	/** The cards to show, in the view's order. */
	entries: DbEntry[];
	/** neod has more of this group than was read. */
	more: boolean;
};

export function groupsNow({
	schema,
	column,
	rows,
	read,
	sorts,
	ctx,
	hideEmpty,
}: {
	schema: DbSchema;
	column: DbColumn;
	/** Every entry at hand, as it is now. */
	rows: readonly DbEntry[];
	/** Absent when all entries are at hand (read as a table, or worked out here). */
	read?: BoardRead;
	sorts: readonly DbSort[] | undefined;
	ctx: DbContext;
	hideEmpty?: boolean;
}): BoardGroup[] {
	const known = read?.column === column.id ? read : undefined;
	const keys: BoardKey[] =
		column.type === "checkbox"
			? ["false", "true"]
			: [null, ...(column.options ?? []).map((o) => o.id)];
	const members = new Map<BoardKey, DbEntry[]>(keys.map((k) => [k, []]));
	/** By how much each group grew since it was read. */
	const delta = new Map<BoardKey, number>();
	const add = (key: BoardKey, by: number) =>
		delta.set(key, (delta.get(key) ?? 0) + by);
	const here = new Set<string>();
	for (const entry of rows) {
		if (entry.deletedAt !== null) continue;
		here.add(entry.id);
		const was = known?.keys.get(entry.id);
		const now = groupKeys(column, entry);
		if (was) for (const key of was) if (!now.includes(key)) add(key, -1);
		for (const key of now) {
			const joined = !was?.includes(key);
			if (known && joined) add(key, 1);
			// One that stood here already and was not read here comes after the last one read.
			const group = known?.groups.find((g) => g.key === key);
			if (!known || joined || group?.ids.has(entry.id))
				members.get(key)?.push(entry);
		}
	}
	for (const [id, was] of known?.keys ?? [])
		if (!here.has(id)) for (const key of was) add(key, -1);
	const groups = keys.map((key): BoardGroup => {
		const entries = sortEntries(schema, members.get(key) ?? [], sorts, ctx);
		const at = known?.groups.find((g) => g.key === key);
		return {
			key,
			name: groupName(column, key),
			colour: column.options?.find((o) => o.id === key)?.colour ?? null,
			count: known
				? Math.max(entries.length, (at?.count ?? 0) + (delta.get(key) ?? 0))
				: entries.length,
			entries,
			more: (at?.next ?? null) !== null,
		};
	});
	return groups.filter((g) => g.count > 0 || (!hideEmpty && !(g.key === null)));
}

/**
 * The groups while a card is dragged: the one for entries without a value is there as a target, also when it is empty, so
 * that a value can be cleared by dragging. An empty one comes last, so that no other group moves under the pointer.
 */
export function withEmptyTarget(
	groups: BoardGroup[],
	column: DbColumn,
): BoardGroup[] {
	const key: BoardKey = column.type === "checkbox" ? "false" : null;
	if (groups.some((g) => g.key === key)) return groups;
	const empty = {
		key,
		name: groupName(column, key),
		colour: null,
		count: 0,
		entries: [],
		more: false,
	};
	return [...groups, empty];
}

const valueFor = (
	column: DbColumn,
	current: unknown,
	from: BoardKey,
	to: BoardKey,
): JsonValue => {
	if (column.type === "checkbox") return to === "true" ? true : null;
	if (column.type === "choice") return to;
	// Several choices: only the one the card was taken from changes, and it keeps its place among them.
	const ids = chosen(column, current);
	const next = ids.flatMap((id) => {
		if (id !== from) return [id];
		return to === null || ids.includes(to) ? [] : [to];
	});
	if (to !== null && !next.includes(to)) next.push(to);
	return next.length ? next : null;
};

/**
 * The commands of a card put into a group, at a place or (without `index`) keeping its own one. One list, so that it is
 * one change and one step of undo.
 */
export function dropCommands({
	column,
	entry,
	from,
	to,
	cards,
	index,
	sorted,
	more,
}: {
	column: DbColumn;
	entry: DbEntry;
	from: BoardKey;
	to: BoardKey;
	/** The cards of the group it goes to, as shown, with the card itself if it is one of them. */
	cards: readonly DbEntry[];
	/** The place among the others. */
	index?: number;
	/** A sorted view has no places. */
	sorted: boolean;
	/** The group has more than is shown. */
	more: boolean;
}): DbCommand[] {
	const commands: DbCommand[] = [];
	if (from !== to)
		commands.push({
			op: "entry.set",
			entry: entry.id,
			column: column.id,
			value: valueFor(column, entry.values[column.id], from, to),
		});
	if (sorted || index === undefined) return commands;
	const others = cards.filter((c) => c.id !== entry.id);
	const at = cards.findIndex((c) => c.id === entry.id);
	if (from === to && at === index) return commands;
	const before = others[index - 1]?.sort ?? null;
	// Two devices can give two entries one key, with no room between them: then before the next other one.
	let after =
		others.slice(index).find((c) => before === null || c.sort > before)?.sort ??
		null;
	if (before === null && after === null) return commands;
	// What follows the last one shown is not known: right after it.
	if (after === null && more && before !== null) after = `${before}1`;
	const sort = orderBetween(before, after);
	if (sort !== entry.sort)
		commands.push({ op: "entry.move", entry: entry.id, sort });
	return commands;
}

/** The values of a card made with a group's "+ New". The group wins over the filters. */
export function newCardValues(
	schema: DbSchema,
	column: DbColumn,
	key: BoardKey,
	filters: readonly (DbFilter | undefined)[],
	today: string,
): Record<string, JsonValue> {
	const values: Record<string, JsonValue> = {};
	for (const filter of filters)
		Object.assign(values, prefill(schema, filter, today));
	const asked = values[column.id];
	delete values[column.id];
	if (key === null) return values;
	if (column.type === "checkbox") {
		if (key === "true") values[column.id] = true;
	} else if (column.type === "choice") values[column.id] = key;
	else
		values[column.id] = [
			...chosen(column, asked).filter((id) => id !== key),
			key,
		];
	return values;
}

/** The column offered to a database that has nothing to group by. */
export function statusColumn(schema: DbSchema, newId: () => string): DbColumn {
	const taken = new Set([
		schema.titleName,
		...schema.columns.map((c) => c.name),
	]);
	let name = "Status";
	for (let n = 2; taken.has(name); n++) name = `Status ${n}`;
	const option = (name: string, colour: DbOption["colour"]): DbOption => ({
		id: newId(),
		name,
		colour,
	});
	return {
		id: newId(),
		name,
		type: "choice",
		options: [
			option("To do", "gray"),
			option("Doing", "orange"),
			option("Done", "green"),
		],
	};
}

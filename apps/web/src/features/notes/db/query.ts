// The pure parts of filters, sorts, saved views and the own order in the web app. Filtering and sorting themselves happen
// on the server, over all entries.
import {
	type DbColumn,
	type DbEntry,
	type DbFilter,
	type DbSchema,
	type DbSort,
	type DbView,
	type JsonValue,
	NOTES_DB_LIMITS,
	orderBetween,
	TITLE_COLUMN,
} from "@neo/shared";
import { titleColumn } from "./model";

export const columnByRef = (
	schema: DbSchema,
	ref: string,
): DbColumn | undefined =>
	ref === TITLE_COLUMN
		? titleColumn(schema)
		: schema.columns.find((c) => c.id === ref);

/** Why entries cannot be moved by hand in this view, or null. A sort or grouping by a column that is gone does nothing. */
export function moveBlocked(
	schema: DbSchema,
	view: DbView | undefined,
	sorts: readonly DbSort[] | undefined,
): string | null {
	const by = (ref: string | undefined) =>
		ref === undefined ? undefined : columnByRef(schema, ref)?.name;
	const sorted = sorts?.map((s) => by(s.column)).find(Boolean);
	if (sorted) return `Sorted by ${sorted}, so entries cannot be moved by hand.`;
	const grouped = by(view?.groupBy);
	if (grouped)
		return `Grouped by ${grouped}, so entries cannot be moved by hand.`;
	return null;
}

/**
 * The sort key that puts an entry at place `to` of the entries shown; null when it cannot go there or is there. With more
 * entries to load, what follows the last one shown is not known.
 */
export function moveSort(
	rows: readonly DbEntry[],
	id: string,
	to: number,
	more: boolean,
): string | null {
	const from = rows.findIndex((e) => e.id === id);
	if (from < 0 || to === from || to < 0 || to >= rows.length) return null;
	if (more && to === rows.length - 1) return null;
	const rest = rows.filter((e) => e.id !== id);
	const before = rest[to - 1]?.sort ?? null;
	// Two devices can give two entries one key, with no room between them: then before the next other one.
	const after = rest.slice(to).find((e) => before === null || e.sort > before);
	return orderBetween(before, after?.sort ?? null);
}

/** The values a new entry needs to be among the ones the filter shows, as far as they can be told. */
export function prefill(
	schema: DbSchema,
	filter: DbFilter | undefined,
	today: string,
): Record<string, JsonValue> {
	const values: Record<string, JsonValue> = {};
	for (const { column: ref, op, value } of filter?.conditions ?? []) {
		const column = schema.columns.find((c) => c.id === ref);
		if (!column || column.id in values) continue;
		const option = (Array.isArray(value) ? value : [value]).find((v) =>
			column.options?.some((o) => o.id === v),
		) as string | undefined;
		let found: JsonValue | undefined;
		switch (column.type) {
			case "checkbox":
				if (op === "is" && value === true) found = true;
				break;
			case "choice":
				if (op === "is") found = option;
				break;
			case "choices":
				if (op === "contains" && option) found = [option];
				break;
			case "number":
				if (op === "is" && typeof value === "number") found = value;
				break;
			case "date":
				if (op === "today") found = { time: false, start: today };
				else if (op === "on" && typeof value === "string")
					found = { time: false, start: value };
				break;
			case "text":
			case "link":
				if ((op === "is" || op === "contains") && typeof value === "string")
					if (value) found = value;
				break;
		}
		if (found === undefined) continue;
		values[column.id] = found;
		if (filter?.match === "any") break;
	}
	return values;
}

/** A click on a column in the list of sorts: by it alone, or the other way round if it already is. */
export function pickSort(sorts: readonly DbSort[], column: string): DbSort[] {
	const there = sorts.find((s) => s.column === column);
	if (!there) return [{ column, dir: "asc" }];
	return sorts.map((s) =>
		s === there ? { ...s, dir: s.dir === "asc" ? "desc" : "asc" } : s,
	);
}

export function addSort(sorts: DbSort[], column: string): DbSort[] {
	if (sorts.length >= NOTES_DB_LIMITS.sorts) return sorts;
	return [...sorts, { column, dir: "asc" }];
}

export function newViewName(views: readonly DbView[], base: string): string {
	const taken = new Set(views.map((v) => v.name));
	let name = base;
	for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
	return name;
}

/** All of a view, also what a later neod put into it, under a new id and name. */
export function copyView(
	views: readonly DbView[],
	view: DbView,
	id: string,
): DbView {
	const name = newViewName(
		views,
		`${view.name.slice(0, NOTES_DB_LIMITS.nameChars - 8)} copy`,
	);
	return { ...view, id, name };
}

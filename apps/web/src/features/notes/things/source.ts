// Which thing a status column is about, for one entry.
import {
	type DbColumn,
	type DbEntry,
	type DbSchema,
	DbThingValue,
	statusSource,
	type ThingKind,
} from "@neo/shared";

export const thingColumns = (schema: DbSchema): DbColumn[] =>
	schema.columns.filter((c) => c.type === "thing");

/** A stack says most about a line, then what runs in it, then the computer: "Stack, else Machine". */
const RANK: readonly ThingKind[] = [
	"stack",
	"container",
	"machine",
	"server",
	"share",
	"backup",
];

/** The columns chosen for this one that are still there; none chosen: the column follows by itself. */
export function chosenFrom(schema: DbSchema, column: DbColumn): string[] {
	const there = new Set(thingColumns(schema).map((c) => c.id));
	return (column.from ?? []).filter((id) => there.has(id));
}

export function statusThing(
	schema: DbSchema,
	entry: DbEntry,
	column: DbColumn,
): DbThingValue | null {
	const from = chosenFrom(schema, column);
	if (from.length) return statusSource({ ...column, from }, entry);
	const all = thingColumns(schema).flatMap((c) => {
		const value = DbThingValue.safeParse(entry.values[c.id]);
		return value.success ? [value.data] : [];
	});
	all.sort((a, b) => RANK.indexOf(a.kind) - RANK.indexOf(b.kind));
	return all[0] ?? null;
}

/** What the column's menu offers: by itself, each column alone, and one before another. */
export function statusChoices(
	schema: DbSchema,
): { label: string; from: string[] }[] {
	const columns = thingColumns(schema);
	const pairs = columns.flatMap((a) =>
		columns
			.filter((b) => b.id !== a.id)
			.map((b) => ({ label: `${a.name}, else ${b.name}`, from: [a.id, b.id] })),
	);
	return [
		{ label: "A stack, else a machine", from: [] },
		// With many columns every pair would be a long list: then the columns alone.
		...(columns.length <= 3 ? pairs : []),
		...columns.map((c) => ({ label: c.name, from: [c.id] })),
	];
}

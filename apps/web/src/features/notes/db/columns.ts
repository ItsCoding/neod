// The pure parts of changing columns and choices in the web app: what a command or a view patch looks like, and the words
// shown. The commands themselves are applied by @neo/shared.
import {
	type DbColumn,
	type DbOption,
	type DbSchema,
	type DbView,
	NOTES_DB_COLOURS,
	type NotesDbTypePlan,
	TITLE_COLUMN,
} from "@neo/shared";
import { MAX_WIDTH, MIN_WIDTH, orderedColumns, typeInfo } from "./model";

export function addColumn(
	schema: DbSchema,
	type: string,
	newId: () => string,
): DbColumn {
	const base = type === "status" ? "Status" : typeInfo(type).label;
	const taken = new Set([
		schema.titleName,
		...schema.columns.map((c) => c.name),
	]);
	let name = base;
	for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
	const column: DbColumn = { id: newId(), name, type };
	if (type === "choice" || type === "choices") column.options = [];
	// None chosen: a stack, else a machine of the line.
	if (type === "status") column.from = [];
	return column;
}

const isShown = (view: DbView | undefined, id: string) =>
	id === TITLE_COLUMN || !view?.hidden?.includes(id);

/** The `order` of the view with the column one shown place to the left (-1) or right (1); null when it cannot go there. */
export function movePatch(
	schema: DbSchema,
	view: DbView | undefined,
	id: string,
	step: -1 | 1,
): { order: string[] } | null {
	if (id === TITLE_COLUMN) return null;
	const order = orderedColumns(schema, view)
		.map((c) => c.id)
		.slice(1);
	const from = order.indexOf(id);
	if (from < 0) return null;
	let to = from + step;
	while (order[to] !== undefined && !isShown(view, order[to] as string))
		to += step;
	if (order[to] === undefined) return null;
	order.splice(from, 1);
	order.splice(to, 0, id);
	return { order };
}

/** "Column 3 of 5", among the shown ones. */
export function columnPlace(
	schema: DbSchema,
	view: DbView | undefined,
	id: string,
): { at: number; of: number } {
	const shown = orderedColumns(schema, view).filter((c) => isShown(view, c.id));
	return { at: shown.findIndex((c) => c.id === id) + 1, of: shown.length };
}

export const widthPatch = (
	view: DbView | undefined,
	id: string,
	width: number,
) => ({
	widths: {
		...view?.widths,
		[id]: Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width))),
	},
});

export function hiddenPatch(
	view: DbView | undefined,
	id: string,
	hide: boolean,
): { hidden: string[] | null } {
	const rest = (view?.hidden ?? []).filter((c) => c !== id);
	const hidden = hide ? [...rest, id] : rest;
	return { hidden: hidden.length ? hidden : null };
}

/** The choice for a typed name: the one that has it, or a new one; null without a name. */
export function newOption(
	options: readonly DbOption[],
	name: string,
	newId: () => string,
): DbOption | null {
	const trimmed = name.trim();
	if (!trimmed) return null;
	const there = options.find((o) => o.name === trimmed);
	if (there) return there;
	const used = new Set(options.map((o) => o.colour));
	const colour =
		NOTES_DB_COLOURS.find((c) => !used.has(c)) ??
		(NOTES_DB_COLOURS[
			options.length % NOTES_DB_COLOURS.length
		] as DbOption["colour"]);
	return { id: newId(), name: trimmed, colour };
}

/**
 * What to say about a column that a menu or an editor is open for and that is not there now. A change of type gives the
 * column a new id, so one of the same name that was not there before means that.
 */
export function goneMessage(
	before: DbSchema,
	now: DbSchema,
	id: string,
): string | null {
	if (id === TITLE_COLUMN || now.columns.some((c) => c.id === id)) return null;
	const name = before.columns.find((c) => c.id === id)?.name;
	const known = new Set(before.columns.map((c) => c.id));
	return now.columns.some((c) => !known.has(c.id) && c.name === name)
		? "The type of this column was changed meanwhile."
		: "This column was deleted meanwhile.";
}

const BECOMES: Record<string, string> = {
	text: "text",
	number: "a number",
	checkbox: "a checkbox",
	date: "a date",
	choice: "a choice",
	choices: "a choice",
	link: "a link",
	file: "a file",
	page: "a reference to a page",
	thing: "a neod thing",
	status: "a status",
};

const values = (n: number) =>
	`${n.toLocaleString("en-GB")} ${n === 1 ? "value" : "values"}`;

export function typeChangeWords(
	name: string,
	from: string,
	to: string,
	plan: Pick<NotesDbTypePlan, "lost" | "lostCount" | "filled">,
) {
	const { lost, lostCount, filled } = plan;
	const title = `Change “${name}” from ${typeInfo(from).label} to ${typeInfo(to).label}?`;
	const becomes = BECOMES[to] ?? typeInfo(to).label;
	const emptied = lost.every((l) => l.after === "");
	if (lostCount === 0)
		return {
			title,
			subtitle: filled
				? `Nothing is lost: ${values(filled)} ${filled === 1 ? "becomes" : "become"} ${becomes}.`
				: "The column has no values yet.",
			confirm: "Change the type",
			loses: false,
			more: 0,
		};
	return {
		title,
		subtitle: `${lostCount.toLocaleString("en-GB")} of ${values(filled)} ${
			emptied ? `cannot become ${becomes}` : "would lose something"
		}.`,
		confirm: `Change and ${emptied ? "empty" : "lose part of"} ${values(lostCount)}`,
		loses: true,
		more: lostCount - lost.length,
	};
}

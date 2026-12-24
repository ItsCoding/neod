// The pure parts of the database page: which columns a view shows, the words for dates, filters, orders and sums, and how the
// keyboard moves in the grid. Filtering, sorting and the commands themselves are in @neo/shared.
import {
	type DbColumn,
	type DbCondition,
	type DbDateValue,
	type DbSchema,
	type DbSort,
	type DbView,
	isKnownColumnType,
	TITLE_COLUMN,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import {
	formatDate,
	formatShortDate,
	formatTime,
	zoneParts,
} from "@/lib/format";

/** A column as the table shows it; the title is one too. */
export type ShownColumn = DbColumn & { width: number; isTitle: boolean };

const WIDTHS: Record<string, number> = {
	title: 260,
	text: 180,
	number: 90,
	checkbox: 70,
	date: 130,
	choice: 120,
	choices: 180,
	link: 180,
	file: 180,
	page: 160,
	thing: 190,
	status: 170,
};
export const MIN_WIDTH = 60;
export const MAX_WIDTH = 2000;

export const titleColumn = (schema: DbSchema): DbColumn => ({
	id: TITLE_COLUMN,
	name: schema.titleName,
	type: "text",
});

/** Every column in the view's order, hidden ones too: the title first, then `order`, then the rest as the database has them. */
export function orderedColumns(
	schema: DbSchema,
	view: DbView | undefined,
): DbColumn[] {
	const rest = new Map(schema.columns.map((c) => [c.id, c]));
	const out: DbColumn[] = [titleColumn(schema)];
	for (const ref of view?.order ?? []) {
		const column = rest.get(ref);
		if (column) {
			out.push(column);
			rest.delete(ref);
		}
	}
	out.push(...rest.values());
	return out;
}

export function viewColumns(
	schema: DbSchema,
	view: DbView | undefined,
): ShownColumn[] {
	const hidden = new Set(view?.hidden ?? []);
	return orderedColumns(schema, view)
		.filter((c) => c.id === TITLE_COLUMN || !hidden.has(c.id))
		.map((column) => {
			const isTitle = column.id === TITLE_COLUMN;
			return {
				...column,
				isTitle,
				width:
					view?.widths?.[column.id] ??
					WIDTHS[isTitle ? "title" : column.type] ??
					160,
			};
		});
}

export const TYPE_INFO: Record<string, { label: string; icon: IconName }> = {
	text: { label: "Text", icon: "type" },
	number: { label: "Number", icon: "hash" },
	checkbox: { label: "Checkbox", icon: "check-circle" },
	date: { label: "Date", icon: "calendar" },
	choice: { label: "One choice", icon: "circle-dot" },
	choices: { label: "Several choices", icon: "tag" },
	link: { label: "Link", icon: "link" },
	file: { label: "File", icon: "paperclip" },
	page: { label: "Reference to a page", icon: "file-text" },
	thing: { label: "neod thing", icon: "at" },
	status: { label: "Status of a neod thing", icon: "activity" },
};

/** The types a column can be given here. */
export const OFFERED_TYPES = Object.keys(TYPE_INFO);

export const typeInfo = (type: string) =>
	TYPE_INFO[type] ?? { label: "Needs a newer neod", icon: "info" as const };

/** Whether this neod knows how to show it. */
export const isShownType = (type: string) => type in TYPE_INFO;

/** A status comes from neod: nothing is typed into it. */
export const isEditableType = (type: string) =>
	isShownType(type) && type !== "status";

// --- dates -------------------------------------------------------------------------------------------------------------

const DAY_MINUTES = 24 * 60;
const pad = (n: number) => String(n).padStart(2, "0");

/** The plain day of an instant, in this device's time zone. */
export function dayOfInstant(at: number): string {
	return new Date(at + zoneParts(at).offsetMs).toISOString().slice(0, 10);
}

/** "09:05", as a time field wants it. */
export function timeOfInstant(at: number): string {
	const minutes = zoneParts(at).minutes % DAY_MINUTES;
	return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** A plain day, written without the year when it is this one. */
function dayLabel(day: string, today: string): string {
	// Noon, so that no time zone moves it to another day.
	const at = new Date(`${day}T12:00:00`);
	return day.slice(0, 4) === today.slice(0, 4)
		? formatShortDate(at)
		: formatDate(at);
}

export function dateLabel(date: DbDateValue, today: string): string {
	const one = (value: string | number) =>
		typeof value === "string"
			? dayLabel(value, today)
			: `${dayLabel(dayOfInstant(value), today)} ${formatTime(value)}`;
	return date.end === undefined
		? one(date.start)
		: `${one(date.start)} – ${one(date.end)}`;
}

export function dateTone(
	date: DbDateValue,
	today: string,
): "late" | "today" | "" {
	const day = (value: string | number) =>
		typeof value === "string" ? value : dayOfInstant(value);
	const first = day(date.start);
	const last = day(date.end ?? date.start);
	if (last < today) return "late";
	return first <= today ? "today" : "";
}

// --- numbers -----------------------------------------------------------------------------------------------------------

const NUMBER = /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/;

export function parseNumberInput(
	text: string,
): { ok: true; value: number | undefined } | { ok: false } {
	const trimmed = text.trim();
	if (trimmed === "") return { ok: true, value: undefined };
	if (!NUMBER.test(trimmed)) return { ok: false };
	const value = Number(trimmed.replace(",", "."));
	return Number.isFinite(value) ? { ok: true, value } : { ok: false };
}

// --- filter and sort ---------------------------------------------------------------------------------------------------

export type Operator = {
	op: string;
	label: string;
	/** What has to be given with it. */
	needs: "nothing" | "text" | "number" | "option" | "day" | "yesno";
};

const EMPTINESS: Operator[] = [
	{ op: "empty", label: "is empty", needs: "nothing" },
	{ op: "notEmpty", label: "is filled in", needs: "nothing" },
];

export function operatorsFor(type: string): Operator[] {
	if (type === "checkbox") return [{ op: "is", label: "is", needs: "yesno" }];
	if (type === "number")
		return [
			{ op: "is", label: "is", needs: "number" },
			{ op: "isNot", label: "is not", needs: "number" },
			{ op: "gt", label: "is more than", needs: "number" },
			{ op: "gte", label: "is at least", needs: "number" },
			{ op: "lt", label: "is less than", needs: "number" },
			{ op: "lte", label: "is at most", needs: "number" },
			...EMPTINESS,
		];
	if (type === "date")
		return [
			{ op: "on", label: "is on", needs: "day" },
			{ op: "before", label: "is before", needs: "day" },
			{ op: "after", label: "is after", needs: "day" },
			{ op: "today", label: "is today", needs: "nothing" },
			{ op: "next7", label: "is in the next 7 days", needs: "nothing" },
			{ op: "overdue", label: "is overdue", needs: "nothing" },
			...EMPTINESS,
		];
	if (type === "choice")
		return [
			{ op: "is", label: "is", needs: "option" },
			{ op: "isNot", label: "is not", needs: "option" },
			...EMPTINESS,
		];
	if (type === "choices")
		return [
			{ op: "contains", label: "has", needs: "option" },
			{ op: "notContains", label: "does not have", needs: "option" },
			...EMPTINESS,
		];
	if (type === "file")
		return [
			{ op: "contains", label: "has a file named", needs: "text" },
			...EMPTINESS,
		];
	if (type === "page" || !isKnownColumnType(type)) return EMPTINESS;
	// A thing is compared by the name that was stored with it.
	if (type === "thing")
		return [
			{ op: "contains", label: "contains", needs: "text" },
			{ op: "notContains", label: "does not contain", needs: "text" },
			...EMPTINESS,
		];
	return [
		{ op: "contains", label: "contains", needs: "text" },
		{ op: "notContains", label: "does not contain", needs: "text" },
		{ op: "is", label: "is", needs: "text" },
		{ op: "isNot", label: "is not", needs: "text" },
		...EMPTINESS,
	];
}

const columnByRef = (schema: DbSchema, ref: string): DbColumn | undefined =>
	ref === TITLE_COLUMN
		? titleColumn(schema)
		: schema.columns.find((c) => c.id === ref);

/** False for a condition that still waits for what to compare with. */
export function isComplete(schema: DbSchema, condition: DbCondition): boolean {
	const column = columnByRef(schema, condition.column);
	const needs = column
		? operatorsFor(column.type).find((o) => o.op === condition.op)?.needs
		: undefined;
	if (needs === undefined || needs === "nothing") return true;
	const { value } = condition;
	return value !== undefined && value !== "";
}

/** "Area is Garden"; null for a condition on a column that is gone, or one that says nothing yet. */
export function conditionLabel(
	schema: DbSchema,
	condition: DbCondition,
): string | null {
	const column = columnByRef(schema, condition.column);
	if (!column || !isComplete(schema, condition)) return null;
	const operator = operatorsFor(column.type).find((o) => o.op === condition.op);
	if (!operator) return `${column.name}: not understood`;
	if (operator.needs === "nothing") return `${column.name} ${operator.label}`;
	const { value } = condition;
	let text: string;
	if (operator.needs === "option") {
		const ids = Array.isArray(value) ? value : [value];
		text =
			ids
				.map((id) => column.options?.find((o) => o.id === id)?.name)
				.filter(Boolean)
				.join(" or ") || "a deleted choice";
	} else if (operator.needs === "yesno") {
		text = value === true ? "ticked" : "not ticked";
	} else text = String(value);
	return `${column.name} ${operator.label} ${text}`;
}

export function sortLabel(schema: DbSchema, sort: DbSort): string | null {
	const column = columnByRef(schema, sort.column);
	if (!column) return null;
	return `${column.name}, ${sort.dir === "asc" ? "first to last" : "last to first"}`;
}

// --- sums --------------------------------------------------------------------------------------------------------------

export function sumChoices(type: string): { fn: string; label: string }[] {
	return [
		{ fn: "count", label: "Count" },
		...(type === "number" ? [{ fn: "sum", label: "Sum (numbers only)" }] : []),
		...(type === "checkbox" ? [{ fn: "checked", label: "Ticked" }] : []),
		{ fn: "filled", label: "Filled in" },
		{ fn: "empty", label: "Empty" },
	];
}

const amount = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 6 });

export function sumLabel(
	fn: string,
	value: number,
): { label: string; value: string } {
	const text = amount.format(value);
	if (fn === "checked") return { label: "", value: `${text} ✓` };
	const label =
		{ count: "Count", sum: "Sum", filled: "Filled", empty: "Empty" }[fn] ?? fn;
	return { label, value: text };
}

// --- keyboard ----------------------------------------------------------------------------------------------------------

export type Cell = { row: number; col: number };

/** Where a key takes the focus in a grid of this size; null for a key that does not move. */
export function moveCell(
	at: Cell,
	key: string,
	ctrl: boolean,
	size: { rows: number; cols: number },
): Cell | null {
	const last = { row: size.rows - 1, col: size.cols - 1 };
	const clamp = (row: number, col: number): Cell => ({
		row: Math.max(0, Math.min(last.row, row)),
		col: Math.max(0, Math.min(last.col, col)),
	});
	switch (key) {
		case "ArrowUp":
			return clamp(at.row - 1, at.col);
		case "ArrowDown":
			return clamp(at.row + 1, at.col);
		case "ArrowLeft":
			return clamp(at.row, at.col - 1);
		case "ArrowRight":
			return clamp(at.row, at.col + 1);
		case "Home":
			return clamp(ctrl ? 0 : at.row, 0);
		case "End":
			return clamp(ctrl ? last.row : at.row, last.col);
		case "PageUp":
			return clamp(at.row - 10, at.col);
		case "PageDown":
			return clamp(at.row + 10, at.col);
		default:
			return null;
	}
}

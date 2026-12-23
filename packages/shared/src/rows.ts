import type { z } from "zod";

// Lists of things that somebody else named (a Docker host, this one or another box): one odd project name, number or row must not
// take the whole list with it. A row is shown as far as it is valid: a bad entry of a list or map field goes alone, a field
// nobody knows is dropped, any other bad field becomes unknown (null) or, when it is optional, absent. A row that still does not
// fit is left out.

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** `row` as the schema takes it, repaired as far as that goes; null when it cannot be shown. The row is not changed. */
export function fitRow<T>(schema: z.ZodType<T>, row: unknown): T | null {
	const first = schema.safeParse(row);
	if (first.success) return first.data;
	if (!isObject(row)) return null;
	const copy: Fields = { ...row };
	/** Entries of list and map fields that go, by field. */
	const bad = new Map<string, Set<string>>();
	/** Fields that are wrong as a whole. */
	const wrong = new Set<string>();
	for (const issue of first.error.issues) {
		if (issue.code === "unrecognized_keys" && issue.path.length === 0) {
			for (const key of issue.keys) delete copy[key];
			continue;
		}
		const [field, part] = issue.path;
		if (typeof field !== "string") return null;
		const value = copy[field];
		if (part !== undefined && (Array.isArray(value) || isObject(value)))
			bad.set(field, (bad.get(field) ?? new Set()).add(String(part)));
		else wrong.add(field);
	}
	for (const [field, parts] of bad) {
		const value = copy[field];
		copy[field] = Array.isArray(value)
			? value.filter((_entry, index) => !parts.has(String(index)))
			: Object.fromEntries(
					Object.entries(value as Fields).filter(([key]) => !parts.has(key)),
				);
	}
	for (const field of wrong) copy[field] = null;
	const second = schema.safeParse(copy);
	if (second.success) return second.data;
	for (const issue of second.error.issues) {
		const [field] = issue.path;
		if (typeof field === "string" && wrong.has(field)) delete copy[field];
	}
	const third = schema.safeParse(copy);
	return third.success ? third.data : null;
}

/** The rows of a list that can be shown, and how many cannot. */
export function rowsThatFit<T>(
	schema: z.ZodType<T>,
	rows: readonly unknown[],
): { rows: T[]; leftOut: number } {
	const fit: T[] = [];
	for (const row of rows) {
		const shown = fitRow(schema, row);
		if (shown !== null) fit.push(shown);
	}
	return { rows: fit, leftOut: rows.length - fit.length };
}

/** `rowsThatFit` that also tells `say` how many rows of a list are left out, once per change (lists are read again and again). */
export function shownRows(say: (what: string, leftOut: number) => void) {
	const said = new Map<string, number>();
	return <T>(
		what: string,
		schema: z.ZodType<T>,
		rows: readonly unknown[],
	): T[] => {
		const { rows: fit, leftOut } = rowsThatFit(schema, rows);
		if (leftOut !== (said.get(what) ?? 0)) {
			said.set(what, leftOut);
			if (leftOut > 0) say(what, leftOut);
		}
		return fit;
	};
}
export type ShownRows = ReturnType<typeof shownRows>;

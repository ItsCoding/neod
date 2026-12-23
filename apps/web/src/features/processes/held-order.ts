import type { ListRow } from "./order";

/**
 * The order holds while somebody works with the list (design 5.1): the rows stay where they are, their values go on,
 * new processes come in at the bottom and an ended one stays, marked. Let go, the list is ordered again.
 */

export interface Shown {
	row: ListRow;
	/** It is gone; `row` is what it was last. */
	ended: boolean;
	/** Not in a list that does not have every process: ended or not, nobody knows. `row` is what it was last. */
	unlisted?: boolean;
	/** It came while the order held. */
	came: boolean;
	children: Shown[];
}

export interface HoldOptions {
	/** The list does not have every process: what is missing is not known to have ended. */
	truncated?: boolean;
	/** Rows that stay although they both came and went during the hold: with the keyboard focus or open details. */
	keep?: ReadonlySet<string>;
}

const fresh = (row: ListRow, came: boolean): Shown => ({
	row,
	ended: false,
	came,
	children: row.children.map((child) => fresh(child, came)),
});

/**
 * What stays of a row that is not in the list any more; null takes it away at once: a row that came and went while the
 * order held was never one to keep a place for, and an app whose processes are all under another name now has moved.
 */
function missing(
	shown: Shown,
	all: ReadonlyMap<string, ListRow>,
	options: HoldOptions,
): Shown | null {
	const children = shown.children
		.filter((child) => !all.has(child.row.id))
		.flatMap((child) => missing(child, all, options) ?? []);
	if (children.length === 0) {
		if (shown.children.some((child) => all.has(child.row.id))) return null;
		if (shown.came && !options.keep?.has(shown.row.id)) return null;
	}
	const ended = shown.ended || !options.truncated;
	return { ...shown, ended, unlisted: !ended, children };
}

/**
 * `previous` is what was on the screen, or null when nothing holds the order. `sorted` is the list as it would be now,
 * `all` every row there is by its id (see `buildRows`).
 */
export function holdOrder(
	previous: readonly Shown[] | null,
	sorted: readonly ListRow[],
	all: ReadonlyMap<string, ListRow>,
	options: HoldOptions = {},
): Shown[] {
	if (!previous) return sorted.map((row) => fresh(row, false));
	const had = new Set(previous.map((s) => s.row.id));
	const kept = previous.flatMap((s) => {
		const now = all.get(s.row.id);
		if (!now) return missing(s, all, options) ?? [];
		// folded into an app now, or into another one: it is shown there, and only there
		if (now.parent !== s.row.parent) return [];
		return {
			row: now,
			ended: false,
			came: s.came,
			children: holdOrder(s.children, now.children, all, options),
		};
	});
	return [
		...kept,
		...sorted.filter((r) => !had.has(r.id)).map((r) => fresh(r, true)),
	];
}

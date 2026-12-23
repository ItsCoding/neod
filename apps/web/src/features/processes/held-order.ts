import type { ListRow } from "./order";

/**
 * The order holds while somebody works with the list (design 5.1): the rows stay where they are, their values go on,
 * new processes come in at the bottom and an ended one stays, marked. Let go, the list is ordered again. The people on a
 * NAS card hold their places in the same way.
 */

/** What can hold its place: a row of the list, or a program on a card. */
export interface HeldRow<R> {
	/** The same over the events. */
	id: string;
	/** The id of the app it is folded into; none at the top. */
	parent?: string;
	children: R[];
}

export interface Shown<R extends HeldRow<R> = ListRow> {
	row: R;
	/** It is gone; `row` is what it was last. */
	ended: boolean;
	/** Not in a list that does not have every process: ended or not, nobody knows. `row` is what it was last. */
	unlisted?: boolean;
	/** It came while the order held. */
	came: boolean;
	children: Shown<R>[];
}

export interface HoldOptions {
	/** The list does not have every process: what is missing is not known to have ended. */
	truncated?: boolean;
	/** Rows that stay although they both came and went during the hold: with the keyboard focus or open details. */
	keep?: ReadonlySet<string>;
}

const fresh = <R extends HeldRow<R>>(row: R, came: boolean): Shown<R> => ({
	row,
	ended: false,
	came,
	children: row.children.map((child) => fresh(child, came)),
});

/**
 * What stays of a row that is not in the list any more; null takes it away at once: a row that came and went while the
 * order held was never one to keep a place for, and an app whose processes are all under another name now has moved.
 */
function missing<R extends HeldRow<R>>(
	shown: Shown<R>,
	all: ReadonlyMap<string, R>,
	options: HoldOptions,
): Shown<R> | null {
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
export function holdOrder<R extends HeldRow<R>>(
	previous: readonly Shown<R>[] | null,
	sorted: readonly R[],
	all: ReadonlyMap<string, R>,
	options: HoldOptions = {},
): Shown<R>[] {
	if (!previous) return sorted.map((row) => fresh(row, false));
	// the rows on the top of the list: those that were there, and those that come
	const top = new Set([
		...previous.map((s) => s.row.id),
		...sorted.map((r) => r.id),
	]);
	const level = (
		previous: readonly Shown<R>[],
		sorted: readonly R[],
	): Shown<R>[] => {
		const had = new Set(previous.map((s) => s.row.id));
		const kept = previous.flatMap((s): Shown<R> | Shown<R>[] => {
			const now = all.get(s.row.id);
			if (!now) return missing(s, all, options) ?? [];
			// folded into an app now, or into another one: it is shown there, and only there. Into one that the list does
			// not show (the filter leaves it out), it stays where it is.
			const moved = now.parent !== s.row.parent;
			if (moved && now.parent !== undefined && top.has(now.parent)) return [];
			return {
				row: moved ? { ...now, parent: s.row.parent } : now,
				ended: false,
				came: s.came,
				children: level(s.children, now.children),
			};
		});
		return [
			...kept,
			...sorted.filter((r) => !had.has(r.id)).map((r) => fresh(r, true)),
		];
	};
	return level(previous, sorted);
}

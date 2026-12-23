import type { ListRow } from "./order";

/**
 * The order holds while somebody works with the list (design 5.1): the rows stay where they are, their values go on,
 * new processes come in at the bottom and an ended one stays, marked. Let go, the list is ordered again.
 */

export interface Shown {
	row: ListRow;
	/** It is gone; `row` is what it was last. */
	ended: boolean;
	children: Shown[];
}

const fresh = (row: ListRow): Shown => ({
	row,
	ended: false,
	children: row.children.map(fresh),
});

const gone = (shown: Shown): Shown => ({
	row: shown.row,
	ended: true,
	children: shown.children.map(gone),
});

/**
 * `previous` is what was on the screen, or null when nothing holds the order. `sorted` is the list as it would be now,
 * `all` every row there is by its id (see `buildRows`).
 */
export function holdOrder(
	previous: readonly Shown[] | null,
	sorted: readonly ListRow[],
	all: ReadonlyMap<string, ListRow>,
): Shown[] {
	if (!previous) return sorted.map(fresh);
	const had = new Set(previous.map((s) => s.row.id));
	const kept = previous.map((s) => {
		const now = all.get(s.row.id);
		return now
			? {
					row: now,
					ended: false,
					children: holdOrder(s.children, now.children, all),
				}
			: gone(s);
	});
	return [...kept, ...sorted.filter((r) => !had.has(r.id)).map(fresh)];
}

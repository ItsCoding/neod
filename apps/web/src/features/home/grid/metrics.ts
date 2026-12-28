/** Rows have a fixed height and a gap of one spacing unit between cells (spec section 7). */
export const ROW_HEIGHT = 152;
export const GAP = 12;
/** A row that holds nothing but a quiet "Needs attention" is one line high. */
export const LINE_HEIGHT = 44;

/** The width of one column in a grid of `width` px with `cols` columns. */
export const columnWidth = (width: number, cols: number): number =>
	(width - GAP * (cols - 1)) / cols;

const NONE: ReadonlySet<number> = new Set();

/** How far down row `y` starts; `lines` are the rows that are one line high. */
export function rowTop(y: number, lines: ReadonlySet<number> = NONE): number {
	let shorter = 0;
	for (const line of lines) if (line < y) shorter += 1;
	return y * (ROW_HEIGHT + GAP) - shorter * (ROW_HEIGHT - LINE_HEIGHT);
}

/** The row that holds the height `py` (the gap under a row belongs to it). */
export function rowAt(py: number, lines: ReadonlySet<number> = NONE): number {
	let y = 0;
	while (rowTop(y + 1, lines) <= py) y += 1;
	return y;
}

/** The row whose top is closest to the height `py`: where a tile dragged there goes. */
export function nearestRow(
	py: number,
	lines: ReadonlySet<number> = NONE,
): number {
	if (py <= 0) return 0;
	const y = rowAt(py, lines);
	return py - rowTop(y, lines) < rowTop(y + 1, lines) - py ? y : y + 1;
}

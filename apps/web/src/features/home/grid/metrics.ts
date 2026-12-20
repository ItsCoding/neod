/** Rows have a fixed height and a gap of one spacing unit between cells (spec section 7). */
export const ROW_HEIGHT = 152;
export const GAP = 12;

/** The width of one column in a grid of `width` px with `cols` columns. */
export const columnWidth = (width: number, cols: number): number =>
	(width - GAP * (cols - 1)) / cols;

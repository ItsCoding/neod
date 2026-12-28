import {
	type HomePlacement,
	type PlacementSize,
	placementSize,
	type TileKind,
	type TileSize,
	WIDTH_CLASS_COLUMNS,
	type WidthClass,
} from "@neo/shared";
import { tileLimits } from "../tiles/limits";

/**
 * The grid of the Overview, as pure functions on a list of placements (no React, no DOM). A layout is the list of `Placement`s of
 * one width class; `cols` is the number of columns it is drawn in. Cells are numbered from the top left: `x` across, `y` down.
 *
 * Rules: a tile never overlaps another; a tile that is in the way is pushed down; gaps are closed upwards (`compact`); a tile is
 * never wider than the grid (a 2-wide tile in a 1-column grid is 1 wide, a full row is as wide as the grid).
 */
export type Placement = HomePlacement;

/** 12 columns from 1100 px, 9 from 760 px, 2 from 340 px, 1 below (the Overview's own width, not the screen's). */
export const COLUMN_BREAKPOINTS = [
	[1100, 12],
	[760, 9],
	[340, 2],
] as const;

export function columnsFor(widthPx: number): 1 | 2 | 9 | 12 {
	for (const [min, columns] of COLUMN_BREAKPOINTS)
		if (widthPx >= min) return columns;
	return 1;
}

/** Desktop is 12 columns, medium 9, phone 2; the 1-column grid shows the phone layout in reading order. */
export function widthClassOf(columns: number): WidthClass {
	if (columns >= 12) return "desktop";
	if (columns >= 9) return "medium";
	return "phone";
}

export const columnsOfClass = (widthClass: WidthClass): number =>
	WIDTH_CLASS_COLUMNS[widthClass];

/** The cells a size covers in a grid of `cols` columns. */
export function sizeCells(
	size: PlacementSize,
	cols: number,
): { w: number; h: number } {
	if (size === "row") return { w: cols, h: 1 };
	const [w, h] = size.split("x").map(Number) as [number, number];
	return { w: Math.min(w, cols), h };
}

/** A shape of a tile as the size it takes in a grid of `cols` columns. */
export const gridSize = (shape: TileSize, cols: number): PlacementSize =>
	placementSize(shape, widthClassOf(cols));

type Shapes = {
	kind: TileKind;
	title: string;
	sizes: readonly TileSize[];
	defaultSize: TileSize;
};

/** Whether tiles take any width in this grid (12 and 9 columns) rather than the sizes of a menu (a phone). */
export const freeSizes = (cols: number): boolean =>
	cols >= WIDTH_CLASS_COLUMNS.medium;

/** From this many columns a tile draws its wide shape (between one tile width, 3, and two, 6). */
const WIDE_FROM = 5;

/** The fewest columns a tile takes at `rows` rows, or null when it has no drawing that high. */
const least = (tile: Shapes, rows: number): number | null =>
	tileLimits(tile)[rows === 1 ? "short" : "tall"];

/** The shape a tile draws at a size in a grid of `cols` columns; undefined when it has none for that size. */
export function shapeOf(
	tile: Shapes,
	size: PlacementSize,
	cols: number,
): TileSize | undefined {
	const exact = tile.sizes.find((shape) => gridSize(shape, cols) === size);
	if (exact || !freeSizes(cols) || size === "row") return exact;
	const { w, h } = sizeCells(size, cols);
	if (w === cols && h === 1 && tile.sizes.includes("row")) return "row";
	const min = least(tile, h);
	if (min === null || w < min) return undefined;
	const order: TileSize[] =
		h === 1 ? ["1x1", "2x1"] : (["1x2", "2x2"] as const).slice();
	if (w >= WIDE_FROM) order.reverse();
	return order.find((shape) => tile.sizes.includes(shape));
}

/** The placement, at the tile's default size when the tile has no shape for its own (another version, or written by hand). */
export const supported = (
	p: Placement,
	tile: Shapes,
	cols: number,
): Placement =>
	shapeOf(tile, p.size, cols)
		? p
		: { ...p, size: gridSize(tile.defaultSize, cols) };

/**
 * The size a resize to `w` columns and `h` rows gives a tile standing at column `x`, on a grid with free sizes: inside the grid,
 * one or two rows, never narrower than the tile's smallest width at that height (the tile moves left when that needs more).
 */
export function fitSize(
	tile: Shapes,
	cols: number,
	x: number,
	w: number,
	h: number,
): { x: number; size: PlacementSize } {
	const { short, tall, row } = tileLimits(tile);
	let rows: 1 | 2 = h >= 2 && tall !== null ? 2 : 1;
	if (rows === 1 && short === null) {
		if (row && x === 0 && w >= cols) return { x: 0, size: "row" };
		rows = 2;
	}
	const min = (rows === 1 ? short : tall) ?? 1;
	const wide = Math.max(min, Math.min(cols - x, w));
	return {
		x: Math.min(x, cols - wide),
		size: wide === cols && rows === 1 && row ? "row" : `${wide}x${rows}`,
	};
}

/** Gives a tile the size of a resize to `w` columns and `h` rows (`fitSize`); the others make room and the gaps close. */
export function resizeTo(
	layout: Placement[],
	cols: number,
	id: string,
	tile: Shapes,
	w: number,
	h: number,
): Placement[] {
	const found = layout.find((p) => p.id === id);
	if (!found) return layout;
	const fitted = fitSize(tile, cols, found.x, w, h);
	const next = layout.map((p) => (p.id === id ? { ...p, ...fitted } : p));
	return compact(resolve(next, cols, id), cols);
}

/**
 * What a resize says (shown under the edit bar and read out), and whether the tile is as narrow as it goes. `atEdge` says that
 * it was asked to get wider and stands at the right edge.
 */
export function sizeWords(
	tile: Shapes,
	cols: number,
	size: PlacementSize,
	atEdge = false,
): { text: string; smallest: boolean } {
	const { w, h } = sizeCells(size, cols);
	const smallest = w === least(tile, h);
	const rows = h === 1 ? "row" : "rows";
	const limit = atEdge
		? " It is at the right edge. Move it left to make it wider."
		: smallest
			? " This is its smallest width."
			: "";
	return {
		text: `${tile.title}: ${w} of ${cols} columns wide, ${h} ${rows} high.${limit}`,
		smallest,
	};
}

type Rect = { x: number; y: number; w: number; h: number };

const rectOf = (p: Placement, cols: number): Rect => ({
	x: p.x,
	y: p.y,
	...sizeCells(p.size, cols),
});

const overlaps = (a: Rect, b: Rect): boolean =>
	a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Reading order: top to bottom, then left to right. */
export const byReading = (a: Placement, b: Placement): number =>
	a.y - b.y || a.x - b.x;

const clampX = (x: number, w: number, cols: number): number =>
	Math.max(0, Math.min(x, cols - w));

/** The cells every tile covers, so a test can see that none overlap. */
export function overlapping(layout: Placement[], cols: number): boolean {
	for (let i = 0; i < layout.length; i += 1)
		for (let j = i + 1; j < layout.length; j += 1) {
			const a = layout[i];
			const b = layout[j];
			if (a && b && overlaps(rectOf(a, cols), rectOf(b, cols))) return true;
		}
	return false;
}

/** The number of rows the layout covers. */
export function rowsOf(layout: Placement[], cols: number): number {
	return layout.reduce((rows, p) => {
		const { h } = sizeCells(p.size, cols);
		return Math.max(rows, p.y + h);
	}, 0);
}

/**
 * Closes the gaps upwards (gravity): every tile, in reading order, moves up row by row for as long as the cell above is free,
 * and stops at the first tile in its way: it never jumps over one. Columns stay as they are (clamped to the grid).
 */
export function compact(layout: Placement[], cols: number): Placement[] {
	const placed: Placement[] = [];
	for (const tile of [...layout].sort(byReading)) {
		const { w, h } = sizeCells(tile.size, cols);
		const x = clampX(tile.x, w, cols);
		const blocked = (at: number): boolean =>
			placed.some((other) => overlaps({ x, y: at, w, h }, rectOf(other, cols)));
		let y = Math.max(0, tile.y);
		while (blocked(y)) y += 1;
		while (y > 0 && !blocked(y - 1)) y -= 1;
		placed.push({ ...tile, x, y });
	}
	// keep the caller's order, so a list that is rendered does not reshuffle
	return layout.map((t) => placed.find((p) => p.id === t.id) ?? t);
}

/**
 * Makes a layout valid for `cols`: columns clamped, overlaps pushed down, gaps closed. Used on what was stored (another
 * version, another column count) before it is drawn.
 */
export function normalize(layout: Placement[], cols: number): Placement[] {
	return compact(resolve(layout, cols, null), cols);
}

/**
 * Pushes tiles that overlap down. `anchor` (the id of the tile that is being moved) keeps its place and the others make room;
 * without one the earlier tile in reading order keeps its place.
 */
function resolve(
	layout: Placement[],
	cols: number,
	anchor: string | null,
): Placement[] {
	const fixed: Placement[] = [];
	const first = layout.find((p) => p.id === anchor);
	const order = [...layout].sort(byReading);
	const moving = first
		? [first, ...order.filter((p) => p.id !== first.id)]
		: order;
	for (const tile of moving) {
		const { w, h } = sizeCells(tile.size, cols);
		const x = clampX(tile.x, w, cols);
		let y = Math.max(0, tile.y);
		for (;;) {
			const hit = fixed.find((other) =>
				overlaps({ x, y, w, h }, rectOf(other, cols)),
			);
			if (!hit) break;
			// jump under what is in the way
			y = hit.y + sizeCells(hit.size, cols).h;
		}
		fixed.push({ ...tile, x, y });
	}
	return layout.map((t) => fixed.find((p) => p.id === t.id) ?? t);
}

/** The first free place for a tile of `size`: the top-most row, the left-most column that fits. */
export function firstFree(
	layout: Placement[],
	cols: number,
	size: PlacementSize,
): { x: number; y: number } {
	const { w, h } = sizeCells(size, cols);
	for (let y = 0; ; y += 1)
		for (let x = 0; x + w <= cols; x += 1)
			if (
				!layout.some((other) => overlaps({ x, y, w, h }, rectOf(other, cols)))
			)
				return { x, y };
}

/** Adds a tile at `at`, or in the first free place; the others make room. */
export function place(
	layout: Placement[],
	cols: number,
	tile: Omit<Placement, "x" | "y">,
	at?: { x: number; y: number },
): Placement[] {
	const spot = at ?? firstFree(layout, cols, tile.size);
	const added: Placement = { ...tile, x: spot.x, y: spot.y };
	return compact(resolve([...layout, added], cols, tile.id), cols);
}

/**
 * Moves a tile to a cell. A free cell: the gaps close upwards (the tile comes up to the first row it can sit in, but never past a
 * tile). A cell another tile covers: when that is one tile and it fits where the moved tile was, the two swap places; otherwise
 * moving down puts the tile below the tiles it was dropped on, and moving up or sideways makes the tiles in its way go down.
 * A move down never ends where it started (the gaps closing do not undo it): into a hole it goes below the first tile under the hole,
 * and a swap that the gaps would undo becomes a move below. Only a tile with nothing under it in its columns stays. An unknown id
 * changes nothing.
 */
export function move(
	layout: Placement[],
	cols: number,
	id: string,
	to: { x: number; y: number },
): Placement[] {
	const tile = layout.find((p) => p.id === id);
	if (!tile) return layout;
	const { w, h } = sizeCells(tile.size, cols);
	const target: Rect = { x: clampX(to.x, w, cols), y: Math.max(0, to.y), w, h };
	const others = layout.filter((p) => p.id !== id);
	const hits = others.filter((o) => overlaps(target, rectOf(o, cols)));
	const put = (list: Placement[], x: number, y: number) =>
		compact(
			resolve(
				list.map((p) => (p.id === id ? { ...p, x, y } : p)),
				cols,
				id,
			),
			cols,
		);

	const down = target.y > tile.y;
	/** Whether the moved tile ended in another column or lower than it started (gravity can bring it back). */
	const changed = (list: Placement[]): boolean => {
		const now = list.find((p) => p.id === id);
		return now !== undefined && (now.x !== tile.x || now.y > tile.y);
	};
	/** Whether a tile is still under the moved tile in its columns (it rests on another column, so gravity keeps it where it is). */
	const somethingBelow = (list: Placement[]): boolean => {
		const now = list.find((p) => p.id === id);
		if (!now) return false;
		const size = sizeCells(now.size, cols);
		return list.some(
			(o) =>
				o.id !== id &&
				o.y >= now.y + size.h &&
				o.x < now.x + size.w &&
				now.x < o.x + sizeCells(o.size, cols).w,
		);
	};
	// For a move down: the first outcome that puts the tile somewhere else; else one that changes the layout and leaves nothing
	// under the tile (the tiles under it went up past it, which gravity lets them); else the tile goes below all of them; else the
	// first outcome that changes anything.
	const best = (outcomes: Placement[][]): Placement[] => {
		const first = outcomes.find(changed);
		if (first) return first;
		const differs = outcomes.filter((list) => !sameLayout(list, layout));
		const clear = differs.find((list) => !somethingBelow(list));
		if (clear) return clear;
		const lowest = Math.max(
			...others
				.filter((o) => overlaps({ ...target, y: 0, h: 1e6 }, rectOf(o, cols)))
				.map((o) => o.y + sizeCells(o.size, cols).h),
		);
		const bottom = put(layout, target.x, lowest);
		return !sameLayout(bottom, layout) && !somethingBelow(bottom)
			? bottom
			: (differs[0] ?? outcomes[0] ?? layout);
	};

	const only = hits.length === 1 ? hits[0] : undefined;
	let swap: Placement[] | null = null;
	if (only) {
		// the displaced tile takes the place the moved one leaves, when it fits there
		const cells = sizeCells(only.size, cols);
		const swapped: Rect = {
			x: clampX(tile.x, cells.w, cols),
			y: tile.y,
			...cells,
		};
		const fits =
			!overlaps(swapped, target) &&
			!others.some(
				(o) => o.id !== only.id && overlaps(swapped, rectOf(o, cols)),
			);
		if (fits)
			swap = compact(
				layout.map((p) =>
					p.id === id
						? { ...p, x: target.x, y: target.y }
						: p.id === only.id
							? { ...p, x: swapped.x, y: swapped.y }
							: p,
				),
				cols,
			);
	}
	if (!down) return swap ?? put(layout, target.x, target.y);

	const outcomes: Placement[][] = swap ? [swap] : [];
	if (hits.length > 0) {
		// down onto tiles that cannot swap: the tile goes below them (the gap it leaves closes)
		const below = Math.max(...hits.map((o) => o.y + sizeCells(o.size, cols).h));
		outcomes.push(put(layout, target.x, below));
	} else {
		// A free cell: the gap closes and may bring the tile straight back (a wide tile below rests on another column, so the cell is
		// a hole). Then it is a move onto the first tile under the hole in the tile's columns.
		const result = put(layout, target.x, target.y);
		outcomes.push(result);
		if (!changed(result)) {
			const lower = others.filter(
				(o) =>
					o.y >= target.y &&
					o.x < target.x + w &&
					target.x < o.x + sizeCells(o.size, cols).w,
			);
			if (lower.length > 0)
				outcomes.push(
					move(layout, cols, id, {
						x: target.x,
						y: Math.min(...lower.map((o) => o.y)),
					}),
				);
		}
	}
	return best(outcomes);
}

/**
 * One arrow key press: one column or one row. Sideways into a neighbour that stands beside the tile in the same row, the two
 * trade places as a whole (a single column would only push the neighbour down).
 */
export function nudge(
	layout: Placement[],
	cols: number,
	id: string,
	dx: number,
	dy: number,
): Placement[] {
	const tile = layout.find((p) => p.id === id);
	if (!tile) return layout;
	const { w, h } = sizeCells(tile.size, cols);
	const to = {
		x: clampX(tile.x + dx, w, cols),
		y: Math.max(0, tile.y + dy),
	};
	if (dx !== 0 && dy === 0) {
		const [next, ...more] = layout.filter(
			(o) => o.id !== id && overlaps({ ...to, w, h }, rectOf(o, cols)),
		);
		if (next && more.length === 0 && next.y === tile.y) {
			const wide = sizeCells(next.size, cols).w;
			const beside = dx > 0 ? next.x >= tile.x + w : next.x + wide <= tile.x;
			if (beside) {
				// the pair keeps the columns it covered: the one now on the left takes the leftmost of them
				const mine = dx > 0 ? next.x + wide - w : next.x;
				const theirs = dx > 0 ? tile.x : tile.x + w - wide;
				const traded = layout.map((p) =>
					p.id === id
						? { ...p, x: mine }
						: p.id === next.id
							? { ...p, x: theirs }
							: p,
				);
				return compact(resolve(traded, cols, id), cols);
			}
		}
	}
	return move(layout, cols, id, to);
}

/**
 * Changes a tile's size. Refused (null) when the tile does not support the size. The tile keeps its top-left cell; the others make
 * room and the gaps close.
 */
export function resize(
	layout: Placement[],
	cols: number,
	id: string,
	size: PlacementSize,
	allowed: readonly PlacementSize[],
): Placement[] | null {
	if (!allowed.includes(size)) return null;
	if (!layout.some((p) => p.id === id)) return null;
	const next = layout.map((p) => (p.id === id ? { ...p, size } : p));
	return compact(resolve(next, cols, id), cols);
}

/** The shapes of a tile that differ in what they show at `cols` columns (a 2-wide tile is 1 wide in one column: both look the same). */
export function distinctSizes(
	shapes: readonly TileSize[],
	cols: number,
): TileSize[] {
	const seen = new Set<string>();
	return shapes.filter((shape) => {
		const { w, h } = sizeCells(gridSize(shape, cols), cols);
		const key = `${w}x${h}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** The size a pointer-drawn box of `w` x `h` cells is closest to, among the tile's sizes. */
export function nearestSize(
	sizes: readonly PlacementSize[],
	cols: number,
	w: number,
	h: number,
): PlacementSize | null {
	let best: PlacementSize | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const size of sizes) {
		const cells = sizeCells(size, cols);
		const distance = (cells.w - w) ** 2 + (cells.h - h) ** 2;
		if (distance < bestDistance) {
			best = size;
			bestDistance = distance;
		}
	}
	return best;
}

/**
 * The same tiles in a grid of `cols` columns, in reading order: each tile goes to the first place at or after the previous one
 * where it fits, so the order a person reads (left to right, top to bottom) never changes, whatever the column count.
 */
export function toColumns(layout: Placement[], cols: number): Placement[] {
	const order = [...layout].sort(byReading);
	const placed: Placement[] = [];
	let cursor = { x: 0, y: 0 };
	for (const tile of order) {
		const { w, h } = sizeCells(tile.size, cols);
		let spot: { x: number; y: number } | null = null;
		for (let y = cursor.y; spot === null; y += 1)
			for (let x = y === cursor.y ? cursor.x : 0; x + w <= cols; x += 1)
				if (
					!placed.some((other) => overlaps({ x, y, w, h }, rectOf(other, cols)))
				) {
					spot = { x, y };
					break;
				}
		placed.push({ ...tile, ...spot });
		cursor = spot;
	}
	return layout.map((t) => placed.find((p) => p.id === t.id) ?? t);
}

/**
 * The rows that are one line high: those of a tile that is `quiet`, one row high and alone in its row. `across` are the columns
 * of a tile that is being dragged: where the quiet tile does not cover them the dragged one can stand beside it, so for the
 * pointer that row has its whole height.
 */
export function lineRows(
	layout: readonly Placement[],
	cols: number,
	quiet: (p: Placement) => boolean,
	across?: { x: number; w: number },
): Set<number> {
	const lines = new Set<number>();
	for (const p of layout) {
		const { w, h } = sizeCells(p.size, cols);
		if (!quiet(p) || h !== 1) continue;
		if (across && (across.x >= p.x + w || across.x + across.w <= p.x)) continue;
		const beside = layout.some(
			(q) => q !== p && q.y <= p.y && p.y < q.y + sizeCells(q.size, cols).h,
		);
		if (!beside) lines.add(p.y);
	}
	return lines;
}

/** The pixel box of a tile: `colW` and `rowH` are the cell size, `gap` the space between cells. */
export function boxOf(
	p: Placement,
	cols: number,
	colW: number,
	rowH: number,
	gap: number,
): { left: number; top: number; width: number; height: number } {
	const { w, h } = sizeCells(p.size, cols);
	return {
		left: p.x * (colW + gap),
		top: p.y * (rowH + gap),
		width: w * colW + (w - 1) * gap,
		height: h * rowH + (h - 1) * gap,
	};
}

/**
 * The cell a tile whose top-left corner is at a pixel position is closest to (clamped at the left and top; the bottom is open:
 * dragging below adds rows).
 */
export function cellAt(
	px: number,
	py: number,
	colW: number,
	rowH: number,
	gap: number,
): { x: number; y: number } {
	return {
		x: Math.max(0, Math.round(px / (colW + gap))),
		y: Math.max(0, Math.round(py / (rowH + gap))),
	};
}

/** Whether two layouts put the same tiles in the same places at the same sizes (order in the list does not matter). */
export function sameLayout(a: Placement[], b: Placement[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((p) => {
		const q = b.find((o) => o.id === p.id);
		return q !== undefined && q.x === p.x && q.y === p.y && q.size === p.size;
	});
}

/**
 * The size one step wider, narrower, taller or shorter (`dw`, `dh` are -1, 0 or 1): the supported size closest to the wanted box in
 * that direction, or null when the tile has none. Shift and the arrow keys use it.
 */
export function stepSize(
	sizes: readonly PlacementSize[],
	cols: number,
	current: PlacementSize,
	dw: number,
	dh: number,
): PlacementSize | null {
	const here = sizeCells(current, cols);
	const wantW = Math.min(cols, Math.max(1, here.w + dw));
	const wantH = Math.max(1, here.h + dh);
	const toward = (now: number, then: number, d: number) =>
		d > 0 ? then > now : d < 0 ? then < now : true;
	let best: PlacementSize | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const size of sizes) {
		const cells = sizeCells(size, cols);
		if (cells.w === here.w && cells.h === here.h) continue;
		if (!toward(here.w, cells.w, dw) || !toward(here.h, cells.h, dh)) continue;
		// a step along one axis keeps the other as it is
		if ((dw === 0 && cells.w !== here.w) || (dh === 0 && cells.h !== here.h))
			continue;
		const distance = (cells.w - wantW) ** 2 + (cells.h - wantH) ** 2;
		if (distance < bestDistance) {
			best = size;
			bestDistance = distance;
		}
	}
	return best;
}

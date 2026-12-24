import {
	type LayoutId,
	offeredLayouts,
	placeOf,
	placeRect,
	ZONES,
} from "./layouts";
import {
	CASCADE_STEP,
	KEEP_VISIBLE,
	SNAP_CORNER,
	SNAP_EDGE,
	TITLE_BAR_HEIGHT,
} from "./limits";
import type { Rect, Size, TileZone } from "./types";

/** Pure window geometry: no DOM, no React. Every function returns a new value. */

const round = (rect: Rect): Rect => ({
	x: Math.round(rect.x),
	y: Math.round(rect.y),
	w: Math.round(rect.w),
	h: Math.round(rect.h),
});

export const sameRect = (a: Rect, b: Rect) =>
	a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/**
 * Keeps a window usable inside `area`: size between `min` and the area, and the title bar reachable: at
 * least KEEP_VISIBLE px of the width and the whole title bar height stay inside the area.
 * An area smaller than `min` wins over `min` (the window shrinks below its minimum rather than leaving the screen).
 */
export function clampRect(rect: Rect, area: Rect, min: Size): Rect {
	const w = Math.min(Math.max(rect.w, min.w), area.w);
	const h = Math.min(Math.max(rect.h, min.h), area.h);
	const keep = Math.min(KEEP_VISIBLE, w);
	const x = Math.min(
		Math.max(rect.x, area.x + keep - w),
		area.x + area.w - keep,
	);
	const y = Math.min(
		Math.max(rect.y, area.y),
		area.y + area.h - Math.min(TITLE_BAR_HEIGHT, h),
	);
	return round({ x, y, w, h });
}

/** Offset of the first cascade position from the area's top-left corner. */
const CASCADE_X = 40;
const CASCADE_Y = 24;
/** A new window leaves room for at least this many cascade steps (the window shrinks to make it). */
const CASCADE_ROOM = 3;

/**
 * The first position of a new window: `index` windows are already open, each step shifts down and right. A new window
 * lies wholly inside `area` (the window layer minus the menu bar and the Dock): it shrinks to leave room for a few steps,
 * and the steps start over when the next one would not fit, so no window opens under the Dock (P-42).
 */
export function cascade(
	index: number,
	size: Size,
	area: Rect,
	min: Size,
): Rect {
	const w = Math.min(
		size.w,
		Math.round(area.w * 0.92),
		area.w - CASCADE_X - CASCADE_ROOM * CASCADE_STEP,
	);
	const h = Math.min(
		size.h,
		Math.round(area.h * 0.92),
		area.h - CASCADE_Y - CASCADE_ROOM * CASCADE_STEP,
	);
	const fitW = Math.max(w, min.w);
	const fitH = Math.max(h, min.h);
	// How many steps fit before the window would reach past the area; at most eight, then start over.
	const room = Math.min(area.w - fitW - CASCADE_X, area.h - fitH - CASCADE_Y);
	const steps = Math.min(8, Math.max(1, Math.floor(room / CASCADE_STEP) + 1));
	const step = index % steps;
	const placed = clampRect(
		{
			x: area.x + CASCADE_X + step * CASCADE_STEP,
			y: area.y + CASCADE_Y + step * CASCADE_STEP,
			w,
			h,
		},
		area,
		min,
	);
	// Wholly inside: a window larger than the area was already shrunk by `clampRect`.
	return {
		...placed,
		x: Math.max(area.x, Math.min(placed.x, area.x + area.w - placed.w)),
		y: Math.max(area.y, Math.min(placed.y, area.y + area.h - placed.h)),
	};
}

/** The rectangle of a tile zone inside `area`. */
export function zoneRect(zone: TileZone | "max", area: Rect): Rect {
	return zone === "max" ? { ...area } : placeRect(ZONES[zone], area);
}

/** What letting a dragged window go does: maximize, or a place of a layout. */
export type SnapTarget =
	{ kind: "max" } | { kind: "place"; layout: LayoutId; index: number };

const place = (layout: LayoutId, index: number): SnapTarget => ({
	kind: "place",
	layout,
	index,
});

export const targetRect = (target: SnapTarget, area: Rect): Rect =>
	target.kind === "max"
		? { ...area }
		: placeRect(
				placeOf(target.layout, target.index) ?? { x: 0, y: 0, w: 1, h: 1 },
				area,
			);

/**
 * The snap target under the pointer (coordinates relative to the window layer): a side edge gives a half, a corner a
 * quarter, the top edge maximize, and the bottom edge a third where the desktop is wide enough for thirds. Outside `area`
 * counts as touching the edge.
 */
export function snapAt(
	pointer: { x: number; y: number },
	area: Rect,
): SnapTarget | null {
	const nearLeft = pointer.x <= area.x + SNAP_EDGE;
	const nearRight = pointer.x >= area.x + area.w - SNAP_EDGE;
	const nearTop = pointer.y <= area.y + SNAP_EDGE;
	const nearBottom = pointer.y >= area.y + area.h - SNAP_EDGE;
	const inTopCorner = pointer.y <= area.y + SNAP_CORNER;
	const inBottomCorner = pointer.y >= area.y + area.h - SNAP_CORNER;
	const inLeftCorner = pointer.x <= area.x + SNAP_CORNER;
	const inRightCorner = pointer.x >= area.x + area.w - SNAP_CORNER;

	if (nearLeft || nearRight) {
		if (inTopCorner) return place("quarters", nearLeft ? 0 : 1);
		if (inBottomCorner) return place("quarters", nearLeft ? 2 : 3);
		return place("halves", nearLeft ? 0 : 1);
	}
	if (nearTop) {
		if (inLeftCorner) return place("quarters", 0);
		if (inRightCorner) return place("quarters", 1);
		return { kind: "max" };
	}
	if (nearBottom) {
		if (inLeftCorner) return place("quarters", 2);
		if (inRightCorner) return place("quarters", 3);
		if (offeredLayouts(area.w).some((layout) => layout.id === "thirds")) {
			const third = Math.floor((pointer.x - area.x) / (area.w / 3));
			return place("thirds", Math.min(2, Math.max(0, third)));
		}
	}
	return null;
}

export type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/**
 * The window rectangle while one edge or corner is dragged by (dx, dy) from `start`. The opposite edge stays
 * put, the size never goes below `min`, and the dragged edge stays inside `area`.
 */
export function resizeRect(
	start: Rect,
	edge: Edge,
	dx: number,
	dy: number,
	min: Size,
	area: Rect,
): Rect {
	let left = start.x;
	let top = start.y;
	let right = start.x + start.w;
	let bottom = start.y + start.h;
	const minW = Math.min(min.w, area.w);
	const minH = Math.min(min.h, area.h);
	// A window that already sticks out of the area (allowed while moving) keeps its edge: no jump on the first move.
	if (edge.includes("e")) {
		const limit = Math.max(area.x + area.w, right);
		right = Math.max(Math.min(right + dx, limit), left + minW);
	}
	if (edge.includes("w")) {
		const limit = Math.min(area.x, left);
		left = Math.min(Math.max(left + dx, limit), right - minW);
	}
	if (edge.includes("s")) {
		const limit = Math.max(area.y + area.h, bottom);
		bottom = Math.max(Math.min(bottom + dy, limit), top + minH);
	}
	if (edge.includes("n")) {
		const limit = Math.min(area.y, top);
		top = Math.min(Math.max(top + dy, limit), bottom - minH);
	}
	return round({ x: left, y: top, w: right - left, h: bottom - top });
}

/** The window rectangle for a keyboard resize by (dw, dh) from the top-left corner. */
export function growRect(
	rect: Rect,
	dw: number,
	dh: number,
	min: Size,
	area: Rect,
): Rect {
	return resizeRect(rect, "se", dw, dh, min, area);
}

/**
 * Where a maximized or tiled window lands when it is dragged by the title bar: its restore size, positioned
 * so the pointer keeps the same relative spot on the title bar.
 */
export function pickUpRect(
	current: Rect,
	restore: Rect | null,
	pointer: { x: number; y: number },
	area: Rect,
	min: Size,
): Rect {
	const size = restore ?? current;
	const w = Math.min(size.w, area.w);
	const h = Math.min(size.h, area.h);
	const ratio = current.w > 0 ? (pointer.x - current.x) / current.w : 0.5;
	return clampRect(
		{ x: pointer.x - ratio * w, y: pointer.y - 16, w, h },
		area,
		min,
	);
}

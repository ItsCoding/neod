import {
	CASCADE_STEP,
	KEEP_VISIBLE,
	SNAP_CORNER,
	SNAP_EDGE,
	TITLE_BAR_HEIGHT,
} from "./limits";
import type { Rect, Size, SnapZone, TileZone } from "./types";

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
	const halfW = Math.floor(area.w / 2);
	const halfH = Math.floor(area.h / 2);
	const left = area.x;
	const right = area.x + halfW;
	const top = area.y;
	const bottom = area.y + halfH;
	switch (zone) {
		case "max":
			return { ...area };
		case "left":
			return { x: left, y: top, w: halfW, h: area.h };
		case "right":
			return { x: right, y: top, w: area.w - halfW, h: area.h };
		case "tl":
			return { x: left, y: top, w: halfW, h: halfH };
		case "tr":
			return { x: right, y: top, w: area.w - halfW, h: halfH };
		case "bl":
			return { x: left, y: bottom, w: halfW, h: area.h - halfH };
		case "br":
			return { x: right, y: bottom, w: area.w - halfW, h: area.h - halfH };
	}
}

/**
 * The snap zone under the pointer (coordinates relative to the window layer): an edge within `threshold`
 * gives a half, the corners a quarter, the top edge maximize. The bottom edge alone is not a zone.
 * Outside `area` counts as touching the edge. `quarters: false` turns the corners into plain halves.
 */
export function zoneAt(
	pointer: { x: number; y: number },
	area: Rect,
	opts: { threshold?: number; quarters?: boolean } = {},
): SnapZone | null {
	const threshold = opts.threshold ?? SNAP_EDGE;
	const quarters = opts.quarters ?? true;
	const nearLeft = pointer.x <= area.x + threshold;
	const nearRight = pointer.x >= area.x + area.w - threshold;
	const nearTop = pointer.y <= area.y + threshold;
	const nearBottom = pointer.y >= area.y + area.h - threshold;
	const inTopCorner = pointer.y <= area.y + SNAP_CORNER;
	const inBottomCorner = pointer.y >= area.y + area.h - SNAP_CORNER;
	const inLeftCorner = pointer.x <= area.x + SNAP_CORNER;
	const inRightCorner = pointer.x >= area.x + area.w - SNAP_CORNER;

	if (nearLeft || nearRight) {
		const side = nearLeft ? "left" : "right";
		if (quarters) {
			if (inTopCorner) return nearLeft ? "tl" : "tr";
			if (inBottomCorner) return nearLeft ? "bl" : "br";
		}
		return side;
	}
	if (nearTop) {
		if (quarters && inLeftCorner) return "tl";
		if (quarters && inRightCorner) return "tr";
		return "max";
	}
	if (nearBottom && quarters) {
		if (inLeftCorner) return "bl";
		if (inRightCorner) return "br";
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

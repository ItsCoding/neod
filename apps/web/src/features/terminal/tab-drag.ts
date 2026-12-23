import type { Rect } from "@/features/desktop/types";

/** What a dragged tab would do where the pointer is (spec 14, 3.3). Pure: the drag session asks on every move. */

/** How far above or below its title bar a tab is still being reordered, not torn off. */
const TEAR_OFF = 24;
/** How close to the left or right edge of the window layer a drop tiles the new window. */
const EDGE_ZONE = 12;

export type TabDragWindow = {
	/** The instance (or `main`) of a Terminal window; null for any other window. */
	terminal: string | null;
	bounds: Rect;
	/** Its title bar. */
	bar: Rect;
};

export type TabDrop =
	| { kind: "reorder" }
	/** Onto the title bar of the Terminal window `target`. */
	| { kind: "dock"; target: string }
	/** A window of its own. */
	| { kind: "undock" }
	/** A window of its own, tiled. */
	| { kind: "tile"; zone: "left" | "right" }
	/** The window has one tab: the window moves. */
	| { kind: "move" };

type Point = { x: number; y: number };

const inside = (p: Point, r: Rect, margin = 0) =>
	p.x >= r.x &&
	p.x <= r.x + r.w &&
	p.y >= r.y - margin &&
	p.y <= r.y + r.h + margin;

export function decideTabDrop({
	pointer,
	windows,
	source,
	tabCount,
	area,
}: {
	pointer: Point;
	/** Every window on screen, bottom to top. */
	windows: readonly TabDragWindow[];
	/** The Terminal window the tab is dragged from. */
	source: string;
	tabCount: number;
	/** The window layer. */
	area: Rect;
}): TabDrop {
	const bar = windows.find((w) => w.terminal === source)?.bar;
	const several = tabCount > 1;
	if (several && bar && inside(pointer, bar)) return { kind: "reorder" };
	// Only the top-most window under the pointer counts: a covered title bar takes nothing.
	const top = windows.findLast((w) => inside(pointer, w.bounds));
	if (top?.terminal && top.terminal !== source && inside(pointer, top.bar))
		return { kind: "dock", target: top.terminal };
	if (!several) return { kind: "move" };
	if (bar && inside(pointer, bar, TEAR_OFF)) return { kind: "reorder" };
	if (pointer.x <= area.x + EDGE_ZONE) return { kind: "tile", zone: "left" };
	if (pointer.x >= area.x + area.w - EDGE_ZONE)
		return { kind: "tile", zone: "right" };
	return { kind: "undock" };
}

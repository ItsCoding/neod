import type { DesktopState, Rect } from "@/features/desktop/types";
import { windowNameOf } from "./windows";

/**
 * What a dragged tab would do where the pointer is (spec 14, 3.3). `decideTabDrop` is the pure table the drag asks on
 * every move; `readDragScene` and the two helpers after it say what is on screen for it.
 */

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

export type Point = { x: number; y: number };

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

/** A window on screen as the drag sees it, rects in client coordinates. */
export type SceneWindow = TabDragWindow & { element: Element };

export type DragScene = {
	/** The desktop's window layer: the ghost is drawn into it. */
	layer: HTMLElement;
	/** Where windows live, in client coordinates (the drop table) and in the layer's own (where a new window goes). */
	area: Rect;
	bounds: Rect;
	/** The Terminal window the tab is in. */
	source: string;
	/** Bottom to top. */
	windows: SceneWindow[];
};

const rectOf = (element: Element): Rect => {
	const { x, y, width, height } = element.getBoundingClientRect();
	return { x, y, w: width, h: height };
};

/** What is on screen when a tab of the strip `from` starts to be dragged; null outside a desktop window. */
export function readDragScene(
	from: Element,
	state: DesktopState,
	source: string,
): DragScene | null {
	const layer = from.closest<HTMLElement>(".wm-windows");
	if (!layer) return null;
	const origin = layer.getBoundingClientRect();
	const windows = state.order.flatMap((id) => {
		const win = state.windows[id];
		const element = layer.querySelector(`[data-wm-id="${id}"]`);
		const bar = element?.querySelector(".wm-bar");
		if (
			!win ||
			!element ||
			!bar ||
			win.state === "minimized" ||
			// A window of another desktop takes no tab: it is not on screen.
			win.desk !== state.desk
		)
			return [];
		return [
			{
				terminal: win.app === "terminal" ? windowNameOf(win.key) : null,
				bounds: rectOf(element),
				bar: rectOf(bar),
				element,
			},
		];
	});
	const bounds = state.area;
	return {
		layer,
		area: { ...bounds, x: origin.x + bounds.x, y: origin.y + bounds.y },
		bounds,
		source,
		windows,
	};
}

/** Where a tab let go over the title bar of `window` at `x` goes: before which tab (null: at the end), and the caret. */
export function insertionAt(
	window: Element,
	x: number,
): { beforeId: string | null; caret: number } {
	const chips = [
		...window.querySelectorAll<HTMLElement>(".wm-bar .trm-tab[data-tab]"),
	];
	const before = chips.find((chip) => {
		const rect = chip.getBoundingClientRect();
		return x < rect.x + rect.width / 2;
	});
	const strip = (
		window.querySelector(".wm-bar .trm-tabs-s") ??
		window.querySelector(".wm-bar")
	)?.getBoundingClientRect();
	const last = chips.at(-1)?.getBoundingClientRect();
	const edge = before
		? before.getBoundingClientRect().x - 3
		: last
			? last.x + last.width + 1
			: (strip?.x ?? x);
	return {
		beforeId: before?.dataset.tab ?? null,
		// A full strip is scrolled: the caret stays in the part that is seen.
		caret: strip
			? Math.min(Math.max(edge, strip.x), strip.x + strip.width)
			: edge,
	};
}

/** The preview of a new window, and its size once it is open. */
const PREVIEW = { w: 560, h: 380 };
export const NEW_WINDOW = {
	size: { w: 860, h: 560 },
	min: { w: 360, h: 240 },
};

/**
 * The window a tab let go at `pointer` opens (all in layer coordinates): its title bar under the pointer, the preview
 * held inside `area`. The window itself is larger and the desktop keeps it reachable (`clampRect`).
 */
export function newWindowAt(
	pointer: Point,
	area: Rect,
): { bounds: Rect; outline: Rect } {
	const w = Math.min(PREVIEW.w, area.w);
	const h = Math.min(PREVIEW.h, area.h);
	const x = Math.min(Math.max(pointer.x - 130, area.x), area.x + area.w - w);
	const y = Math.min(Math.max(pointer.y - 19, area.y), area.y + area.h - h);
	return {
		bounds: { x, y, ...NEW_WINDOW.size },
		outline: { x, y, w, h },
	};
}

/** A tab let go away from its own title bar. */
export type TabRelease = {
	scene: DragScene;
	drop: Exclude<TabDrop, { kind: "reorder" }>;
	/** Dock: before which tab of the other window, and where the caret stands. */
	beforeId: string | null;
	caret: number;
	/** Where the tab was pressed and where the pointer is, in client coordinates. */
	from: Point;
	to: Point;
};

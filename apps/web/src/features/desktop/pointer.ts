import type { PointerEvent as ReactPointerEvent } from "react";
import { moveWindows } from "./desk-actions";
import { createDeskHold, dockHit } from "./desk-drop";
import {
	clampRect,
	type Edge,
	pickUpRect,
	resizeRect,
	type SnapTarget,
	sameRect,
	snapAt,
	targetRect,
} from "./geometry";
import type { LayoutId } from "./layouts";
import { DRAG_THRESHOLD, SNAP_EDGE } from "./limits";
import { placeWindow } from "./snap-actions";
import type { DesktopController, DragUi } from "./store";
import type { DeskId, Rect, WinId } from "./types";
import { writeRect } from "./write-rect";

/**
 * Pointer drags (spec 3.2): the frame's left/top/width/height are written to its style in
 * requestAnimationFrame while the pointer moves, and the store is updated once on pointer-up, so dragging one
 * window re-renders nothing. Positions use left/top, never transform.
 */

type Session = {
	controller: DesktopController;
	id: WinId;
	frame: HTMLElement;
	/** The element that holds the pointer capture. */
	target: HTMLElement;
	pointerId: number;
};

/** Pointer position relative to the window layer (the frame's offset parent). */
function layerPoint(
	frame: HTMLElement,
	event: { clientX: number; clientY: number },
) {
	const origin = (
		frame.offsetParent ?? frame.parentElement
	)?.getBoundingClientRect();
	return {
		x: event.clientX - (origin?.left ?? 0),
		y: event.clientY - (origin?.top ?? 0),
	};
}

/**
 * An embedded page with the keyboard gets every key, also the Escape that gives a drag up: out of it. Only for a real
 * drag, so that a plain press leaves the cursor in the page.
 */
export function leaveEmbeddedPage() {
	if (document.activeElement?.matches("iframe")) window.focus();
}

/** Runs `step` for the latest pointer position once per animation frame. */
function drive(
	session: Session,
	onMove: (event: PointerEvent) => Rect | null,
	onEnd: (final: Rect | null, event: PointerEvent | null) => void,
) {
	const { target, pointerId, frame, controller, id } = session;
	let latest: PointerEvent | null = null;
	let frameRequest = 0;
	let rect: Rect | null = null;
	let ended = false;

	const paint = () => {
		frameRequest = 0;
		if (!latest || ended) return;
		const next = onMove(latest);
		if (next) {
			if (!rect) leaveEmbeddedPage();
			rect = next;
			writeRect(frame, next);
		}
	};
	const move = (event: PointerEvent) => {
		if (event.pointerId !== pointerId) return;
		latest = event;
		if (!frameRequest) frameRequest = requestAnimationFrame(paint);
	};
	const finish = (event: PointerEvent | null, cancel: boolean) => {
		if (ended) return;
		ended = true;
		if (frameRequest) cancelAnimationFrame(frameRequest);
		// The last move may not have been painted yet.
		if (!cancel && latest) {
			const next = onMove(latest);
			if (next) rect = next;
		}
		target.removeEventListener("mousedown", press);
		target.removeEventListener("pointermove", move);
		window.removeEventListener("pointerup", up, true);
		window.removeEventListener("pointercancel", gone, true);
		target.removeEventListener("lostpointercapture", cancelled);
		document.removeEventListener("keydown", onKey, true);
		if (target.hasPointerCapture?.(pointerId)) {
			target.releasePointerCapture(pointerId);
		}
		controller.drag.set({ dragging: false, snap: null });
		const final = cancel ? null : rect;
		if (final === null) {
			// Back to what the store says.
			const win = controller.store.getState().windows[id];
			if (win) writeRect(frame, win.bounds);
		}
		onEnd(final, event);
	};
	// The press is only a drag: it takes the keyboard from nowhere, and selects no text on its way (Safari would).
	const press = (event: MouseEvent) => event.preventDefault();
	const up = (event: PointerEvent) => {
		if (event.pointerId === pointerId) finish(event, false);
	};
	const cancelled = () => finish(null, true);
	const gone = (event: PointerEvent) => {
		if (event.pointerId === pointerId) finish(null, true);
	};
	const onKey = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			// The window keeps the keyboard during a drag: a terminal in it must not get this key.
			event.stopPropagation();
			finish(null, true);
		}
	};
	target.addEventListener("mousedown", press);
	target.addEventListener("pointermove", move);
	// On the window: the drag still ends when what holds the pointer is taken off the screen (its window closed).
	window.addEventListener("pointerup", up, true);
	window.addEventListener("pointercancel", gone, true);
	target.addEventListener("lostpointercapture", cancelled);
	document.addEventListener("keydown", onKey, true);
}

function begin(
	event: ReactPointerEvent<HTMLElement>,
	controller: DesktopController,
	id: WinId,
	frame: HTMLElement | null,
): Session | null {
	if (event.button !== 0 || !frame) return null;
	const target = event.currentTarget;
	try {
		target.setPointerCapture(event.pointerId);
	} catch {
		// A synthetic pointer without an active id (tests): dragging still works through the listeners.
	}
	return { controller, id, frame, target, pointerId: event.pointerId };
}

/** The bar opens when the pointer comes this near the middle of the top edge, and closes further away. */
const BAR_NEAR = { x: 110, y: 56 };
const BAR_FAR = { x: 30, y: 120 };

/**
 * The bar of layouts for a pointer at `point` (layer coordinates): open or closed, and the place of the open bar under the
 * pointer (`client` coordinates, against the boxes on screen).
 */
function barAt(
	layer: Element | null,
	wasOpen: boolean,
	point: { x: number; y: number },
	area: Rect,
	client: { x: number; y: number },
): NonNullable<DragUi["bar"]> {
	const bar = layer?.querySelector<HTMLElement>(".wm-snapbar");
	const reach = wasOpen ? (bar?.offsetWidth ?? 0) / 2 + BAR_FAR.x : BAR_NEAR.x;
	const open =
		Math.abs(point.x - (area.x + area.w / 2)) < reach &&
		point.y < (wasOpen ? BAR_FAR.y : BAR_NEAR.y);
	let hit: SnapTarget | null = null;
	if (open) {
		for (const box of bar?.querySelectorAll<HTMLElement>("b[data-layout]") ??
			[]) {
			const r = box.getBoundingClientRect();
			if (
				client.x >= r.left &&
				client.x <= r.right &&
				client.y >= r.top &&
				client.y <= r.bottom
			)
				hit = {
					kind: "place",
					layout: box.dataset.layout as LayoutId,
					index: Number(box.dataset.index),
				};
		}
	}
	return { open, hit };
}

/** Drag the window by its title bar; an edge, a corner or the bar at the top puts it into a place on release. */
export function startMove(
	event: ReactPointerEvent<HTMLElement>,
	controller: DesktopController,
	id: WinId,
	frame: HTMLElement | null,
) {
	const session = begin(event, controller, id, frame);
	if (!session) return;
	const state0 = controller.store.getState();
	const win = state0.windows[id];
	if (!win) return;
	const area = state0.area;
	const layer = session.frame.parentElement;
	const startPointer = { x: event.clientX, y: event.clientY };
	let base: Rect = win.bounds;
	let anchor = startPointer;
	let started = false;
	let target: SnapTarget | null = null;
	let ui = "";
	let over: DeskId | null = null;
	// Held over another desktop's number: the window goes there and takes the view along, so it can be placed.
	const origin = win.desk;
	const hold = createDeskHold((desk) =>
		controller.store.dispatch({ type: "carry", id, desk }),
	);

	drive(
		session,
		(move) => {
			if (!started) {
				if (
					Math.hypot(
						move.clientX - startPointer.x,
						move.clientY - startPointer.y,
					) < DRAG_THRESHOLD
				) {
					return null;
				}
				started = true;
				controller.picker.set(null);
				controller.assist.set(null);
				if (win.state === "maximized" || win.state === "tiled") {
					base = pickUpRect(
						win.bounds,
						win.restore,
						layerPoint(session.frame, move),
						area,
						win.min,
					);
					anchor = { x: move.clientX, y: move.clientY };
				}
			}
			const next = clampRect(
				{
					...base,
					x: base.x + move.clientX - anchor.x,
					y: base.y + move.clientY - anchor.y,
				},
				area,
				win.min,
			);
			// Over the Dock nothing snaps; over a desktop's number the window would move there.
			const dock = dockHit(move.clientX, move.clientY);
			over = dock.desk;
			const shown = controller.store.getState().desk;
			hold.over(over === shown ? null : over);
			const snapping = !dock.dock && controller.prefs.get().snapping.enabled;
			const point = layerPoint(session.frame, move);
			const bar =
				snapping && controller.options.get().bar
					? barAt(
							layer,
							controller.drag.get().bar?.open === true,
							point,
							area,
							{ x: move.clientX, y: move.clientY },
						)
					: null;
			// A place of the open bar counts before the edges; under the open bar only the very top still maximizes.
			target =
				bar?.hit ??
				(snapping && (!bar?.open || point.y <= area.y + SNAP_EDGE)
					? snapAt(point, area)
					: null);
			const key = JSON.stringify([target, bar, over]);
			if (key !== ui) {
				ui = key;
				controller.drag.set({
					dragging: true,
					snap: target ? targetRect(target, area) : null,
					bar,
					moving: true,
					over,
				});
			}
			return next;
		},
		(final) => {
			hold.stop();
			if (!started) return;
			const now = controller.store.getState().windows[id];
			if (!final) {
				// Given up: back to the desktop it came from, and the view with it.
				if (
					now &&
					now.desk !== origin &&
					controller.store.getState().desks.includes(origin)
				)
					controller.store.dispatch({ type: "carry", id, desk: origin });
				return;
			}
			if (over !== null) {
				// Onto a number: there it goes, where it was; the view stays.
				moveWindows(controller, [id], over);
				if (now) writeRect(session.frame, now.bounds);
				return;
			}
			if (target?.kind === "max") {
				controller.store.dispatch({ type: "tile", id, zone: "max" });
				return;
			}
			if (target) {
				placeWindow(controller, id, target.layout, target.index);
				return;
			}
			controller.store.dispatch({ type: "moveTo", id, bounds: final });
			const moved = controller.store.getState().windows[id];
			// A pick-up that ends where the store already says changes nothing in the store: keep the frame in sync.
			if (moved && !sameRect(moved.bounds, final))
				writeRect(session.frame, moved.bounds);
		},
	);
}

/** Drag one edge or corner. */
export function startResize(
	event: ReactPointerEvent<HTMLElement>,
	controller: DesktopController,
	id: WinId,
	frame: HTMLElement | null,
	edge: Edge,
) {
	const session = begin(event, controller, id, frame);
	if (!session) return;
	event.stopPropagation();
	const state0 = controller.store.getState();
	const win = state0.windows[id];
	if (!win) return;
	const startRect = win.bounds;
	let started = false;
	controller.drag.set({ dragging: true, snap: null });
	drive(
		session,
		(move) => {
			const dx = move.clientX - event.clientX;
			const dy = move.clientY - event.clientY;
			started = started || Math.hypot(dx, dy) >= 1;
			return resizeRect(startRect, edge, dx, dy, win.min, state0.area);
		},
		(final) => {
			if (!final || !started) return;
			controller.store.dispatch({ type: "moveTo", id, bounds: final });
		},
	);
}

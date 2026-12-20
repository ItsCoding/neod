import type { PointerEvent as ReactPointerEvent } from "react";
import {
	clampRect,
	type Edge,
	pickUpRect,
	resizeRect,
	sameRect,
	zoneAt,
	zoneRect,
} from "./geometry";
import { DRAG_THRESHOLD } from "./limits";
import type { DesktopController } from "./store";
import type { Rect, SnapZone, WinId } from "./types";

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

function writeRect(frame: HTMLElement, rect: Rect) {
	frame.style.left = `${rect.x}px`;
	frame.style.top = `${rect.y}px`;
	frame.style.width = `${rect.w}px`;
	frame.style.height = `${rect.h}px`;
}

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
		target.removeEventListener("pointermove", move);
		target.removeEventListener("pointerup", up);
		target.removeEventListener("pointercancel", cancelled);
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
	const up = (event: PointerEvent) => {
		if (event.pointerId === pointerId) finish(event, false);
	};
	const cancelled = () => finish(null, true);
	const onKey = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			finish(null, true);
		}
	};
	target.addEventListener("pointermove", move);
	target.addEventListener("pointerup", up);
	target.addEventListener("pointercancel", cancelled);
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

/** Drag the window by its title bar; snaps to a zone near the edges on release. */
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
	const startPointer = { x: event.clientX, y: event.clientY };
	let base: Rect = win.bounds;
	let anchor = startPointer;
	let started = false;
	let zone: SnapZone | null = null;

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
				controller.drag.set({ dragging: true, snap: null });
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
			const snapping = controller.prefs.get().snapping;
			const target = snapping.enabled
				? zoneAt(layerPoint(session.frame, move), area, {
						threshold: snapping.edgeThreshold,
						quarters: snapping.quarters,
					})
				: null;
			if (target !== zone) {
				zone = target;
				controller.drag.set({
					dragging: true,
					snap: target ? zoneRect(target, area) : null,
				});
			}
			return next;
		},
		(final) => {
			if (!final || !started) return;
			if (zone) {
				controller.store.dispatch({ type: "tile", id, zone });
				return;
			}
			controller.store.dispatch({ type: "moveTo", id, bounds: final });
			const now = controller.store.getState().windows[id];
			// A pick-up that ends where the store already says changes nothing in the store: keep the frame in sync.
			if (now && !sameRect(now.bounds, final))
				writeRect(session.frame, now.bounds);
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

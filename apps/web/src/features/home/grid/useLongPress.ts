import {
	type MouseEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useRef,
} from "react";
import { LONG_PRESS_MS } from "@/features/native/long-press";

/** How far a finger may wander before it is a scroll, not a press. */
const SLOP_PX = 10;

/**
 * A finger resting on a tile for 500 ms (touch and pen only; a mouse has the Edit button) calls `onLongPress`, as on iOS widgets.
 * Spread the result on the tile. The click that ends a long press is swallowed, so the tile does not open as well. `null` turns it off.
 */
export function useLongPress(onLongPress: (() => void) | null) {
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const held = useRef(false);
	const origin = useRef({ x: 0, y: 0 });
	const latest = useRef(onLongPress);
	latest.current = onLongPress;
	const clear = useCallback(() => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = null;
	}, []);
	useEffect(() => clear, [clear]);
	return {
		onPointerDown(event: PointerEvent) {
			held.current = false;
			clear();
			if (event.pointerType === "mouse" || !latest.current) return;
			origin.current = { x: event.clientX, y: event.clientY };
			timer.current = setTimeout(() => {
				timer.current = null;
				held.current = true;
				latest.current?.();
			}, LONG_PRESS_MS);
		},
		onPointerMove(event: PointerEvent) {
			if (timer.current === null) return;
			if (
				Math.hypot(
					event.clientX - origin.current.x,
					event.clientY - origin.current.y,
				) > SLOP_PX
			)
				clear();
		},
		onPointerUp: clear,
		onPointerCancel: clear,
		onContextMenu(event: MouseEvent) {
			// the long press of a touch screen ends in a context menu: the tile has its own way
			if (held.current || timer.current !== null) event.preventDefault();
		},
		onClickCapture(event: MouseEvent) {
			if (!held.current) return;
			held.current = false;
			event.preventDefault();
			event.stopPropagation();
		},
	};
}

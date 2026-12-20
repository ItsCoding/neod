import type { AppRef } from "@neo/shared";
import {
	type MouseEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useRef,
} from "react";

/** How long a finger rests on an app before its action sheet opens (native UI spec 7.7). */
export const LONG_PRESS_MS = 500;

export type PressProps = {
	onPointerDown(event: PointerEvent): void;
	onPointerUp(): void;
	onPointerLeave(): void;
	onPointerCancel(): void;
	onContextMenu(event: MouseEvent): void;
	/** The click that ends a long press is not a tap on the app. */
	onClickCapture(event: MouseEvent): void;
};

/**
 * Long-press (500 ms) or right-click on an app: `onMenu(ref)`. Spread `press(ref)` on the app's button. A long press
 * swallows the click that follows, so the sheet does not open the app as well.
 */
export function useAppPress(onMenu: (ref: AppRef) => void) {
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const held = useRef(false);
	const clear = useCallback(() => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = null;
	}, []);
	useEffect(() => clear, [clear]);
	return useCallback(
		(ref: AppRef): PressProps => ({
			onPointerDown(event) {
				// Every press starts clean: on iOS no click follows a long press, so a stale "held" would swallow the next right click.
				held.current = false;
				clear();
				if (event.pointerType === "mouse" && event.button !== 0) return;
				timer.current = setTimeout(() => {
					held.current = true;
					timer.current = null;
					onMenu(ref);
				}, LONG_PRESS_MS);
			},
			onPointerUp: clear,
			onPointerLeave: clear,
			onPointerCancel: clear,
			onContextMenu(event) {
				event.preventDefault();
				clear();
				// A long press on a touch screen ends in a context menu event too: the sheet is already open.
				if (!held.current) onMenu(ref);
			},
			onClickCapture(event) {
				if (!held.current) return;
				held.current = false;
				event.preventDefault();
				event.stopPropagation();
			},
		}),
		[clear, onMenu],
	);
}

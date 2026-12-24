import type { DeskId } from "./types";

/**
 * Dropping onto a desktop's number in the Dock: a dragged window, or the Dock icon of an open app. Both drags hit-test the
 * screen (the pointer is captured by where they started), and holding over a number for a moment switches there.
 */

export const DESK_HOLD_MS = 700;

export type DockHit = {
	/** The pointer is over the Dock: no snapping there. */
	dock: boolean;
	/** The desktop whose number it is over. */
	desk: DeskId | null;
};

export function dockHit(x: number, y: number): DockHit {
	const under = document.elementFromPoint?.(x, y);
	const desk =
		under?.closest<HTMLElement>("[data-desk-drop]")?.dataset.deskDrop;
	return {
		dock: under?.closest(".wm-dock") != null,
		desk: desk === undefined ? null : Number(desk),
	};
}

/** Calls `onHold` once the pointer has rested on one number; moving off it, or on to another, starts over. */
export function createDeskHold(onHold: (desk: DeskId) => void) {
	let at: DeskId | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		clearTimeout(timer);
		at = null;
	};
	return {
		over(desk: DeskId | null) {
			if (desk === at) return;
			stop();
			if (desk === null) return;
			at = desk;
			timer = setTimeout(() => onHold(desk), DESK_HOLD_MS);
		},
		stop,
	};
}

import type { DeskId, DesktopState, Win } from "./types";

/**
 * Several desktops (spec B). A window belongs to one of them; `state.desk` is the one on screen. A desktop's id stays when
 * others are closed; the number the owner sees is its place in the list.
 */

/** The number of a desktop as it is shown, from 1. */
export const deskNumber = (
	state: Pick<DesktopState, "desks">,
	desk: DeskId,
): number => state.desks.indexOf(desk) + 1;

export const onShownDesk = (
	state: Pick<DesktopState, "desk">,
	win: Pick<Win, "desk">,
): boolean => win.desk === state.desk;

/** The windows of a desktop, bottom to top. */
export function windowsOn(
	state: Pick<DesktopState, "order" | "windows">,
	desk: DeskId,
): Win[] {
	return state.order.flatMap((id) => {
		const win = state.windows[id];
		return win?.desk === desk ? [win] : [];
	});
}

/**
 * Where a window's desktop lies from the shown one, in desktops: 0 on screen, -1 one to the left. It is what the frame
 * slides by.
 */
export function deskOffset(
	state: DesktopState,
	win: Pick<Win, "desk">,
): number {
	return state.desks.indexOf(win.desk) - state.desks.indexOf(state.desk);
}

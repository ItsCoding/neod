import { windowsOn } from "./desk-model";
import { focusedElement, isTyping } from "./keyboard";
import { byKeys } from "./keyboard-home";
import { type LayoutId, layoutOf, placeOf } from "./layouts";
import type { DesktopController } from "./store";
import type { DesktopState, WinId } from "./types";

/**
 * Putting a window into a place, from the picker, the drag bar, an edge, a key or a menu: the store change, the sentence
 * for the screen reader and the offer of the other windows are the same for all of them.
 */

/** The windows an offer can name, those of the shown desktop; a change of this set ends the offer. */
export const windowSet = (state: DesktopState) =>
	`${state.desk}: ${windowsOn(state, state.desk)
		.map((win) => win.id)
		.sort()
		.join(" ")}`;

function offer(
	controller: DesktopController,
	id: WinId,
	layout: LayoutId,
	keyboard: boolean,
) {
	if (
		!controller.options.get().offer ||
		!controller.prefs.get().snapping.enabled
	)
		return;
	controller.assist.set({
		layout,
		placed: [id],
		// Someone typing in a terminal, an editor or a field goes on there: the offer does not take the keyboard from it.
		keyboard: keyboard && !isTyping(focusedElement()),
		windows: windowSet(controller.store.getState()),
	});
}

export function placeWindow(
	controller: DesktopController,
	id: WinId,
	layout: LayoutId,
	index: number,
	{ keyboard = false } = {},
) {
	const place = placeOf(layout, index);
	if (!place) return;
	controller.picker.set(null);
	controller.assist.set(null);
	controller.store.dispatch({ type: "snap", id, place });
	const win = controller.store.getState().windows[id];
	if (!win) return;
	controller.announce(`${win.title}: ${layoutOf(layout).places[index]?.name}`);
	offer(controller, id, layout, keyboard);
}

/** The left or right half by key or menu; a second time takes the window out again. */
export function halveWindow(
	controller: DesktopController,
	id: WinId,
	side: "left" | "right",
	{ keyboard = false } = {},
) {
	controller.picker.set(null);
	controller.assist.set(null);
	controller.store.dispatch({ type: "tile", id, zone: side });
	const win = controller.store.getState().windows[id];
	if (win?.state !== "tiled") return;
	controller.announce(
		`${win.title}: ${side === "left" ? "Left" : "Right"} half`,
	);
	offer(controller, id, "halves", keyboard);
}

export function openPicker(
	controller: DesktopController,
	id: WinId,
	{ focus = true, hover = false } = {},
) {
	controller.assist.set(null);
	// The window is not raised here: pointing at the button of a window behind must not reorder anything.
	controller.picker.set({
		id,
		focus,
		hover,
		from: focusedElement(),
		byKeys: byKeys(),
	});
}

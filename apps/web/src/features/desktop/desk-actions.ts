import { deskNumber, windowsOn } from "./desk-model";
import { MAX_DESKS } from "./limits";
import type { DesktopController } from "./store";
import type { DeskId, WinId } from "./types";

/**
 * What the keys, the Dock, the menus and the overview do with desktops: the store change and what is said about it. Which
 * desktop is shown is announced by the shell itself (`announce.ts`).
 */

export function goToDesk(controller: DesktopController, desk: DeskId) {
	controller.store.dispatch({ type: "gotoDesk", desk });
}

/** One desktop to the left or right; at either end it says so. */
export function stepDesk(controller: DesktopController, dir: 1 | -1) {
	const state = controller.store.getState();
	const next = state.desks[state.desks.indexOf(state.desk) + dir];
	if (next !== undefined) goToDesk(controller, next);
	else
		controller.announce(
			dir > 0 ? "This is the last desktop" : "This is the first desktop",
		);
}

/** A new desktop at the end; returns its id, or null when there is no room. */
export function addDesk(
	controller: DesktopController,
	{ go = false } = {},
): DeskId | null {
	if (controller.store.getState().desks.length >= MAX_DESKS) {
		controller.notify(`${MAX_DESKS} desktops is the most`);
		return null;
	}
	controller.store.dispatch({ type: "addDesk", go });
	return controller.store.getState().deskSeq;
}

const count = (n: number) => (n === 1 ? "1 window" : `${n} windows`);

export function removeDesk(controller: DesktopController, desk: DeskId) {
	const before = controller.store.getState();
	if (before.desks.length < 2 || !before.desks.includes(desk)) return;
	const moved = windowsOn(before, desk).length;
	const at = before.desks.indexOf(desk);
	const heir = before.desks[at === 0 ? 1 : at - 1] as DeskId;
	controller.store.dispatch({ type: "removeDesk", desk });
	const after = controller.store.getState();
	controller.notify(
		moved
			? `Desktop closed. ${count(moved)} moved to Desktop ${deskNumber(after, heir)}.`
			: "Desktop closed.",
	);
}

/**
 * Moves windows to another desktop (or a new one) without following them. With `tell`, a message offers to go there.
 */
export function moveWindows(
	controller: DesktopController,
	ids: readonly WinId[],
	target: DeskId | "new",
	{ tell = true, name }: { tell?: boolean; name?: string } = {},
) {
	const { store } = controller;
	const before = store.getState();
	store.dispatch({ type: "moveToDesk", ids, desk: target });
	const after = store.getState();
	const moved = ids.filter(
		(id) => after.windows[id]?.desk !== before.windows[id]?.desk,
	);
	const [first] = moved;
	const win = first ? after.windows[first] : undefined;
	if (!win) return;
	const what = name ?? (moved.length === 1 ? win.title : count(moved.length));
	const text = `${what} moved to Desktop ${deskNumber(after, win.desk)}`;
	controller.announce(text);
	if (tell)
		controller.notify(text, {
			label: "Go there",
			onClick: () => store.dispatch({ type: "focus", id: win.id }),
		});
}

/** "Move to Desktop n" for every other desktop, and "Move to a new desktop": the window's and the Dock icon's menu. */
export function moveItems(
	controller: DesktopController,
	ids: readonly WinId[],
	{ name }: { name?: string } = {},
) {
	const state = controller.store.getState();
	const on = new Set(ids.map((id) => state.windows[id]?.desk));
	return [
		...state.desks
			.filter((desk) => !(on.size === 1 && on.has(desk)))
			.map((desk) => ({
				label: `Move to Desktop ${deskNumber(state, desk)}`,
				icon: "monitor" as const,
				onSelect: () => moveWindows(controller, ids, desk, { name }),
			})),
		{
			label: "Move to a new desktop",
			icon: "plus" as const,
			disabled: state.desks.length >= MAX_DESKS,
			onSelect: () => moveWindows(controller, ids, "new", { name }),
		},
	];
}

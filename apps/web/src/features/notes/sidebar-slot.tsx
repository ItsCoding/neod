import { useCallback, useSyncExternalStore } from "react";
import { useWindow } from "@/lib/window";

/**
 * Where the Notes tree goes in a native window (native UI 9.6). The window frame draws the sidebar column of the app and
 * asks `notesNav.Sidebar` for what is in it; the tree itself belongs to the app (its search, tag filter, open folders, dialogs
 * and the page that is open all live there), so the column only holds an empty `aside` and the app puts its sidebar into it
 * with a portal. One slot per window, found by the window's id.
 */

const slots = new Map<string, HTMLElement>();
const listeners = new Set<() => void>();

function setSlot(id: string, element: HTMLElement | null) {
	if (element) slots.set(id, element);
	else slots.delete(id);
	for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

/** The sidebar column of the window with this id, once the frame has drawn it; null while it is closed or not there yet. */
export function useNotesSidebarSlot(windowId: string | undefined) {
	return useSyncExternalStore(subscribe, () =>
		windowId === undefined ? null : (slots.get(windowId) ?? null),
	);
}

/** The app's sidebar record for the window frame (`notesNav.Sidebar`). */
export function NotesSidebarSlot() {
	const id = useWindow()?.id;
	const ref = useCallback(
		(element: HTMLElement | null) => {
			if (id !== undefined) setSlot(id, element);
		},
		[id],
	);
	return <aside aria-label="Notes sidebar" className="nt-side" ref={ref} />;
}

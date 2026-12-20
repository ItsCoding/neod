import { useCallback, useSyncExternalStore } from "react";
import { useWindow } from "@/lib/window";

/**
 * Where the places and the folder tree go in a native window (native UI 9.5). The window frame draws the sidebar column of
 * the app and asks `filesNav.Sidebar` for what is in it; the places and the tree belong to the file browser (the folder it
 * shows, the folders that are open, "Show hidden files" and the editor's unsaved-changes question all live there), so the
 * column only holds an empty `aside` and the browser puts them into it with a portal. One slot per window, found by the
 * window's id.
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
export function useFilesSidebarSlot(windowId: string | undefined) {
	return useSyncExternalStore(subscribe, () =>
		windowId === undefined ? null : (slots.get(windowId) ?? null),
	);
}

/** The app's sidebar record for the window frame (`filesNav.Sidebar`). */
export function FilesSidebarSlot() {
	const id = useWindow()?.id;
	const ref = useCallback(
		(element: HTMLElement | null) => {
			if (id !== undefined) setSlot(id, element);
		},
		[id],
	);
	return <aside aria-label="Files sidebar" className="fb-side" ref={ref} />;
}

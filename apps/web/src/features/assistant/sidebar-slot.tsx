import { useCallback, useSyncExternalStore } from "react";
import { useWindow } from "@/lib/window";

/**
 * Where the chat rail goes in a native window (native UI 9.9). The window frame draws the sidebar column of the app and asks
 * `assistantNav.Sidebar` for what is in it; the rail belongs to the page (its chats, the open pane, the row menu's export and
 * delete all live there), so the column only holds an empty `aside` and the page puts the rail into it with a portal. One slot
 * per window, found by the window's id (the same way as the Notes tree).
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
export function useAssistantSidebarSlot(windowId: string | undefined) {
	return useSyncExternalStore(subscribe, () =>
		windowId === undefined ? null : (slots.get(windowId) ?? null),
	);
}

/** The app's sidebar record for the window frame (`assistantNav.Sidebar`). */
export function AssistantSidebarSlot() {
	const id = useWindow()?.id;
	const ref = useCallback(
		(element: HTMLElement | null) => {
			if (id !== undefined) setSlot(id, element);
		},
		[id],
	);
	return <div className="asst-side" ref={ref} />;
}

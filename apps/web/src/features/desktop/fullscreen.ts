import type { WinId } from "./types";

/**
 * Browser full screen of a window frame (spec 9.7): the Fullscreen API on the frame, not on the page inside it, so
 * the window's own overlay layer (dialogs and menus of the page) is inside the fullscreen subtree and stays visible.
 */
export function toggleFrameFullscreen(id: WinId): void {
	const frame = document.querySelector<HTMLElement>(`[data-wm-id="${id}"]`);
	if (!frame) return;
	if (document.fullscreenElement === frame) {
		void document.exitFullscreen?.().catch(() => {});
	} else {
		void frame.requestFullscreen?.().catch(() => {});
	}
}

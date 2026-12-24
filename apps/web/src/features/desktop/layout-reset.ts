import { LAYOUT_KEY, LEGACY_LAYOUT_KEY } from "./persistence";
import { createInitialState } from "./reducer";
import type { DesktopController } from "./store";

/**
 * "Reset layout" (spec 9.8): forgets where the windows were. Inside the desktop every window closes; the layout writer then
 * stores that empty state. In the classic view only the stored layout goes, so the desktop starts empty the next time it
 * opens. Pins, desktop icons, folders and the other preferences belong to the owner's synced arrangement (9.5) and are
 * untouched; "Reset desktop" puts those back.
 */
export function resetLayout(controller: DesktopController | null): void {
	if (controller) {
		const { area, seq } = controller.store.getState();
		// The counter goes on, so a window opened right after never reuses the id (and React key) of one just closed.
		controller.store.dispatch({
			type: "replace",
			state: { ...createInitialState(area), seq },
		});
		return;
	}
	try {
		// Both: with only the new one gone, the old one would bring its windows back.
		localStorage.removeItem(LAYOUT_KEY);
		localStorage.removeItem(LEGACY_LAYOUT_KEY);
	} catch {
		// Storage blocked: there is no stored layout to forget.
	}
}

/**
 * The two window switches of Settings > Appearance & Dock that are kept per browser, next to the window layout. They are not
 * part of the server's preferences: that object is strict, and an older neod started again after an update would read a
 * stored object with unknown fields as all defaults (Dock, wallpaper and the rest).
 */
export const WINDOW_OPTIONS_KEY = "neo-desktop-windows:v1";

export type WindowOptions = {
	/** The bar of layouts at the top while a window is dragged. */
	bar: boolean;
	/** After a window is placed, offer the other windows for the free places. */
	offer: boolean;
};

export const DEFAULT_WINDOW_OPTIONS: WindowOptions = { bar: true, offer: true };

export function loadWindowOptions(
	storage: Pick<Storage, "getItem">,
): WindowOptions {
	try {
		const raw = JSON.parse(
			storage.getItem(WINDOW_OPTIONS_KEY) ?? "null",
		) as Partial<WindowOptions> | null;
		return {
			bar: raw?.bar !== false,
			offer: raw?.offer !== false,
		};
	} catch {
		return DEFAULT_WINDOW_OPTIONS;
	}
}

export function saveWindowOptions(
	storage: Pick<Storage, "setItem">,
	options: WindowOptions,
) {
	try {
		storage.setItem(WINDOW_OPTIONS_KEY, JSON.stringify(options));
	} catch {
		// Storage blocked or full: the switch holds until the page is closed.
	}
}

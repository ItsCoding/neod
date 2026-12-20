import { DesktopPrefs, defaultDesktopPrefs } from "@neo/shared";

/**
 * The desktop preferences are the server's (`desktop.prefs`, spec 9.8). This module is the browser's mirror of them in
 * localStorage: the first paint and the `/` redirect use it before the server has answered, and the server's value wins
 * once it arrives (`useDesktopPrefs`).
 */
export type { DesktopPrefs };
export type DockPosition = DesktopPrefs["dock"]["position"];

export const DEFAULT_PREFS: DesktopPrefs = defaultDesktopPrefs();

export const PREFS_KEY = "neo-desktop-prefs:v1";

/** The mirrored preferences, section by section: a section that is unreadable or no longer valid reads as its default. */
export function loadPrefs(storage: Pick<Storage, "getItem">): DesktopPrefs {
	let raw: unknown;
	try {
		raw = JSON.parse(storage.getItem(PREFS_KEY) ?? "null");
	} catch {
		return defaultDesktopPrefs();
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		return defaultDesktopPrefs();
	const stored = raw as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, schema] of Object.entries(DesktopPrefs.shape)) {
		const parsed = schema.safeParse(stored[key]);
		out[key] = parsed.success ? parsed.data : schema.parse(undefined);
	}
	return DesktopPrefs.parse(out);
}

export function savePrefs(
	storage: Pick<Storage, "setItem">,
	prefs: DesktopPrefs,
) {
	try {
		storage.setItem(PREFS_KEY, JSON.stringify(prefs));
	} catch {
		// Storage blocked or full: the mirror is a convenience.
	}
}

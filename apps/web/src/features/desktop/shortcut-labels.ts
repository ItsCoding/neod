import { detectPlatform, type Platform } from "./keyboard";

/**
 * The one place that says how a modifier is written on this platform (P-48): "⌘ K" and "⌥ ⇧ W" on a Mac, "Ctrl K" and
 * "Alt Shift W" elsewhere. The menus, the palette and the shortcut list all read it, so no screen mixes the two styles.
 */

export type Modifiers = { mod: string; alt: string; shift: string };

export function modifiers(platform: Platform = detectPlatform()): Modifiers {
	return platform === "mac"
		? { mod: "⌘", alt: "⌥", shift: "⇧" }
		: { mod: "Ctrl", alt: "Alt", shift: "Shift" };
}

/** The keys of the command chord ("⌘ K"), as separate keys. */
export function modKeys(key: string, platform?: Platform): string[] {
	return [modifiers(platform).mod, key];
}

/** The keys of a window-manager chord ("Alt Shift W"), as separate keys. */
export function chordKeys(key: string, platform?: Platform): string[] {
	const { alt, shift } = modifiers(platform);
	return [alt, shift, key];
}

/** The same keys as one string, for a menu item's `kbd` (the menu splits it at the spaces). */
export const modLabel = (key: string, platform?: Platform) =>
	modKeys(key, platform).join(" ");
export const chordLabel = (key: string, platform?: Platform) =>
	chordKeys(key, platform).join(" ");

import { useCallback, useState, useSyncExternalStore } from "react";
import { clipboardWritten } from "./copied-pictures";

/** Phone layout starts below this width (click dummy: `@media (max-width: 719.98px)`). */
export const DESKTOP_QUERY = "(min-width: 720px)";

export function useMediaQuery(query: string, fallback = true) {
	return useSyncExternalStore(
		(onChange) => {
			const mq = window.matchMedia?.(query);
			mq?.addEventListener("change", onChange);
			return () => mq?.removeEventListener("change", onChange);
		},
		() => window.matchMedia?.(query).matches ?? fallback,
		() => fallback,
	);
}

export const useIsDesktop = () => useMediaQuery(DESKTOP_QUERY);

/**
 * Which shell a device gets (native UI spec 4.3): narrow viewports, and a phone held sideways (touch, no hover, short).
 * Everything else, tablets included, gets the desktop shell.
 */
export const PHONE_QUERY =
	"(max-width: 719.98px), ((hover: none) and (pointer: coarse) and (max-height: 540px))";

/** A touch device: no hover, a coarse pointer. Turning it is no reason to offer the other shell's layout. */
export const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

/** True on a phone (the chrome follows the device; the layout follows the app's width). */
export const usePhoneDevice = (): boolean => useMediaQuery(PHONE_QUERY, false);

/** Controlled when `value` is given, otherwise keeps its own state seeded by `defaultValue`. */
export function useControllable<T>(
	value: T | undefined,
	defaultValue: T,
	onChange?: (next: T) => void,
) {
	const [inner, setInner] = useState(defaultValue);
	const current = value === undefined ? inner : value;
	const set = useCallback(
		(next: T) => {
			setInner(next);
			onChange?.(next);
		},
		[onChange],
	);
	return [current, set] as const;
}

/** Copies the text; true when the browser took it, false when there is no clipboard (plain http) or it refused. */
export async function copyText(text: string): Promise<boolean> {
	clipboardWritten();
	try {
		const clipboard = navigator.clipboard;
		if (!clipboard) return false;
		await clipboard.writeText(text);
		return true;
	} catch {
		// clipboard unavailable (insecure context) or refused
		return false;
	}
}

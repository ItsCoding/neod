import { act } from "@testing-library/react";

/**
 * matchMedia mock driven by `setDesktop` and `setScheme`:
 * - `(min-width: 720px)` (the desktop query) is `desktop`;
 * - the phone query (`max-width: 719.98px`, native UI spec 4.3) is its opposite;
 * - `prefers-color-scheme: light | dark` follows `scheme` (default dark);
 * - anything else answers like the desktop query, as before.
 * `touch` is a device without hover and with a coarse pointer (`(hover: none) and (pointer: coarse)` on its own).
 * `landscapePhone` is a phone held sideways: wide (the desktop query is true) and still a phone (the phone query is true too).
 */
export function mockViewport(
	desktop: boolean,
	options: {
		scheme?: "light" | "dark";
		landscapePhone?: boolean;
		touch?: boolean;
	} = {},
) {
	let isDesktop = desktop;
	const touch = options.touch ?? false;
	const landscapePhone = options.landscapePhone ?? false;
	let scheme: "light" | "dark" = options.scheme ?? "dark";
	const listeners = new Set<() => void>();
	const matches = (query: string) => {
		if (/prefers-color-scheme:\s*light/.test(query)) return scheme === "light";
		if (/prefers-color-scheme:\s*dark/.test(query)) return scheme === "dark";
		if (query.includes("max-width: 719.98px"))
			return !isDesktop || landscapePhone;
		// The touch query alone (no width term): a device without hover and with a coarse pointer.
		if (query.includes("pointer: coarse")) return touch;
		return isDesktop;
	};
	window.matchMedia = ((query: string) => ({
		get matches() {
			return matches(query);
		},
		media: query,
		onchange: null,
		addEventListener: (_: string, fn: () => void) => listeners.add(fn),
		removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	})) as unknown as typeof window.matchMedia;
	const fire = () =>
		act(() => {
			for (const fn of listeners) fn();
		});
	return {
		setDesktop(next: boolean) {
			isDesktop = next;
			fire();
		},
		/** The system switches between light and dark. */
		setScheme(next: "light" | "dark") {
			scheme = next;
			fire();
		},
	};
}

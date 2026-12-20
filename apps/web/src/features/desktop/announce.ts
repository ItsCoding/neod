import type { DesktopState } from "./types";

/** The sentence for the polite live region when the window set changes, or null (spec 3.5). */
export function describeChange(
	prev: DesktopState,
	next: DesktopState,
): string | null {
	for (const win of Object.values(next.windows)) {
		const before = prev.windows[win.id];
		if (!before) return `${win.title} opened`;
		if (before.state !== "minimized" && win.state === "minimized") {
			return `${win.title} minimized`;
		}
		if (before.state === "minimized" && win.state !== "minimized") {
			return `${win.title} restored`;
		}
	}
	for (const win of Object.values(prev.windows)) {
		if (!next.windows[win.id]) return `${win.title} closed`;
	}
	return null;
}

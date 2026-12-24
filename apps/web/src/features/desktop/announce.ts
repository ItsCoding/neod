import { deskNumber } from "./desk-model";
import type { DesktopState } from "./types";

/** The sentence for the polite live region when the window set changes, or null (spec 3.5). */
export function describeChange(
	prev: DesktopState,
	next: DesktopState,
): string | null {
	// Another desktop is shown (and no window came or went with it): that is what there is to say.
	if (
		prev.desk !== next.desk &&
		Object.keys(prev.windows).join() === Object.keys(next.windows).join()
	)
		return `Desktop ${deskNumber(next, next.desk)} of ${next.desks.length}`;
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

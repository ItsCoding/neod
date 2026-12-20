import { focusManager } from "@tanstack/react-query";
import { useEffect } from "react";

/** The cover of the auth gate (the signed-out sign-in): the keys that belong to it. */
const COVER = ".auth-overlay";

/** The cover's own fields: the only places in it that take a paste, a cut or typed input. */
const FIELD =
	"input, textarea, select, [contenteditable]:not([contenteditable='false'])";

/** Events that carry keys or data to whatever listens on the page; while the cover is up they are held back as below. */
const GUARDED = [
	"keydown",
	"keyup",
	"keypress",
	"beforeinput",
	"paste",
	"cut",
	"copy",
	"dragover",
	"drop",
] as const;

/** Dragging and dropping is off everywhere while covered, the cover included: the browser must not open a dropped file. */
const DRAG = new Set<string>(["dragover", "drop"]);

/** What the browser must not do on its own either: take a paste into the page, open a dropped file. */
const CANCELLED = new Set<string>(["paste", "dragover", "drop"]);

/** Whether `event` may go on to the page's listeners: keys anywhere in the cover (its buttons and tabs need them), data only in its fields. */
function passes(event: Event): boolean {
	const key = event.type.startsWith("key");
	if (key && (event as KeyboardEvent).key === "Tab") return true;
	if (DRAG.has(event.type)) return false;
	const target = event.target;
	if (!(target instanceof Element) || !target.closest(COVER)) return false;
	return key || target.closest(FIELD) !== null;
}

/**
 * What a cover over the mounted desktop must make true besides the picture, while `covered`:
 * - the focus is on the cover (its password field, or the cover itself): no element of the desktop keeps it, no terminal or text
 *   field goes on taking keys, and nothing stays focused inside an embedded app (a frame is left by focusing the page);
 * - no key and no data reach the desktop: the window manager's shortcuts (close, minimise, open the launcher, the dock digits),
 *   every other key handler of the page, and the handlers of `paste`, `drop`, `cut`, `copy` and `beforeinput` (a Drop window
 *   would upload the clipboard) see only what the cover's own fields get (and Tab, to move into it). A paste or a drop aimed at
 *   the cover itself (it holds the focus where no field autofocuses) is stopped like one outside it. Keys typed in the cover's
 *   fields cannot be held back at `window` without keeping them from the cover's own handlers too, so they go on, and the page's
 *   key listeners ignore them while a cover is up (`coverUp()` in lib/signed-out.ts);
 * - TanStack Query is told the page is not in focus, so no query polls on an interval or refetches on focus (the session is gone:
 *   each would only answer 401). `useInFront` (lib/visible-interval.ts) reads the same cover for the window's own polls.
 * When the cover goes, the browser's own idea of focus is restored (which refetches what went stale).
 */
export function useCoverGuards(covered: boolean): void {
	useEffect(() => {
		if (!covered) return;
		const active = document.activeElement;
		if (active instanceof HTMLElement && !active.closest(COVER)) active.blur();
		// Blurring an element of the page leaves the focus on `body`; a frame of an embedded app is left only by focusing
		// something of this page, so the cover takes it (its field already has it when it autofocused).
		const cover = document.querySelector<HTMLElement>(COVER);
		if (cover && !cover.contains(document.activeElement)) cover.focus();
		focusManager.setFocused(false);
		// On `window`, in the capture phase: before the capture listeners of `document` that the desktop installs.
		const guard = (event: Event) => {
			if (passes(event)) return;
			// The keys are not cancelled: the browser's own shortcuts (reload, the developer tools) stay the browser's.
			if (CANCELLED.has(event.type)) event.preventDefault();
			event.stopImmediatePropagation();
		};
		for (const type of GUARDED) window.addEventListener(type, guard, true);
		return () => {
			for (const type of GUARDED) window.removeEventListener(type, guard, true);
			focusManager.setFocused(undefined);
		};
	}, [covered]);
}

import { useEffect } from "react";
import { coverUp } from "@/lib/signed-out";
import { focusWindow } from "./arrow-focus";
import { isTyping } from "./keyboard";
import type { DesktopController } from "./store";

/** What is open on top of the windows and has the keyboard while it is: menus, lists, dialogs, all desktops. */
const OVERLAYS = "[role='dialog'], [role='menu'], [role='listbox']";
/** A press on these selects nothing, whatever is still selected around them ("select all", a message's own buttons). */
const NO_TEXT = "button, .wm-bar, .wm-rz, .wm-split";
const MODIFIERS = ["Shift", "Control", "Alt", "Meta", "AltGraph"];

/** What was used last. A finger or a pen (`touch`) never moves the keyboard: no on-screen keyboard out of nowhere. */
let last: "keys" | "mouse" | "touch" = "keys";
export const byKeys = () => last === "keys";

/** Whether the keyboard may stay where the mouse left it, with `frame` the window that looks focused. */
function atHome(active: Element | null, frame: Element): boolean {
	if (active && active !== document.body) {
		// In the window, but not left on a button of its title bar.
		if (frame.contains(active))
			return isTyping(active) || !active.closest(".wm-bar");
		// An icon of the desktop, a card of the offer, a field beside the windows: the mouse put the keyboard there.
		if (active.closest(".wm-icons, .wm-assist")) return true;
		if (!active.closest(".wm-win") && isTyping(active)) return true;
	}
	return [...document.querySelectorAll(OVERLAYS)].some(
		(open) => !open.closest(".wm-win, .wm-assist"),
	);
}

/** Text is selected where the press was. (Old text elsewhere can stay selected through a press on the Dock or a bar.) */
function selects(pressed: Node | null): boolean {
	const selection = getSelection();
	return Boolean(
		pressed &&
			selection?.isCollapsed === false &&
			selection.getRangeAt(0).intersectsNode(pressed),
	);
}

/**
 * When a mouse press ends, the keyboard goes to the window that looks focused, where the user was last typing in it
 * (WindowFrame keeps that place). Only text the press selected holds it back, since taking the keyboard would undo the
 * selection: then it goes once the text is copied, or with the next press. No key is moved or sent on. Someone who uses the
 * keys stays where they are.
 */
export function useKeyboardHome({ store }: DesktopController) {
	useEffect(() => {
		last = "keys";
		/** The mouse button is held: nothing moves, and a key (Escape in a drag) belongs to what is being done with it. */
		let down = false;
		/** What the mouse pressed last, if that can be text. */
		let pressed: Node | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const front = () =>
			document.querySelector(`[data-wm-id="${store.getState().focused}"]`);
		const goHome = () => {
			const id = store.getState().focused;
			const frame = front();
			if (down || !id || !frame || coverUp()) return;
			if (!atHome(document.activeElement, frame) && !selects(pressed))
				focusWindow(id);
		};
		// Once the event has done its work: what it opens, closes or moves is there by then.
		const later = () => {
			if (last !== "mouse") return;
			clearTimeout(timer);
			timer = setTimeout(goHome);
		};
		const press = (event: PointerEvent) => {
			last = ["touch", "pen"].includes(event.pointerType) ? "touch" : "mouse";
			down = last === "mouse";
			const target = event.target as Element;
			// The whole message: a selection that starts on its icon, which holds no text, is still a selection in it.
			pressed =
				down && !target.closest(NO_TEXT)
					? (target.closest(".toast") ?? target)
					: null;
			// A press here leaves an embedded page of a window behind, also where a drag refuses the browser's own handling of
			// the press: that page must not get the Escape of the drag. (WebKit does not blur a frame.) A press on the page's
			// own window brings that one forward and leaves the cursor in it.
			const active = document.activeElement;
			if (
				down &&
				active?.matches("iframe") &&
				!front()?.contains(active) &&
				!active.closest(".wm-win")?.contains(target)
			)
				window.focus();
		};
		const release = () => {
			down = false;
			later();
		};
		// Copied with whatever keys the browser and the layout have for it, or from the browser's menu.
		const copied = () => {
			if (!selects(pressed)) return;
			pressed = null;
			last = "mouse";
			later();
		};
		const key = (event: KeyboardEvent) => {
			if (!down && !MODIFIERS.includes(event.key)) last = "keys";
		};
		// The browser's own drag (a file, a link) cancels the pointer and ends with `dragend`. A context menu opens on the press
		// on macOS and Linux, and the release goes to it.
		const releases = ["pointerup", "dragend", "contextmenu"] as const;
		window.addEventListener("pointerdown", press, true);
		for (const type of releases) window.addEventListener(type, release, true);
		// A menu that closes puts the keyboard on its button a moment after the click.
		window.addEventListener("focusin", later, true);
		window.addEventListener("copy", copied, true);
		window.addEventListener("keydown", key, true);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("pointerdown", press, true);
			for (const type of releases)
				window.removeEventListener(type, release, true);
			window.removeEventListener("focusin", later, true);
			window.removeEventListener("copy", copied, true);
			window.removeEventListener("keydown", key, true);
		};
	}, [store]);
}

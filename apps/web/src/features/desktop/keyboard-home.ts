import { useEffect } from "react";
import { coverUp } from "@/lib/signed-out";
import { focusWindow } from "./arrow-focus";
import { focusedElement, isTyping } from "./keyboard";
import type { DesktopController } from "./store";

/** What is open on top of the windows and has the keyboard while it is: menus, lists, dialogs, all desktops. */
const OVERLAYS = "[role='dialog'], [role='menu'], [role='listbox']";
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
		// An embedded page (the click was inside it and never reached this page), an icon of the desktop, a card of the
		// offer, a field beside the windows: the mouse put the keyboard there.
		if (active.matches("iframe") || active.closest(".wm-icons, .wm-assist"))
			return true;
		if (!active.closest(".wm-win") && isTyping(active)) return true;
	}
	return [...document.querySelectorAll(OVERLAYS)].some(
		(open) => !open.closest(".wm-win, .wm-assist"),
	);
}

const textSelected = () => getSelection()?.isCollapsed === false;

/**
 * After a mouse action the keyboard goes to the window that looks focused, where the user was last typing in it
 * (WindowFrame keeps that place): when the button is released, or, while text is selected (taking the keyboard would
 * undo that), with the next key. Losing the focus moves nothing. Someone who uses the keys stays where they are.
 */
export function useKeyboardHome({ store }: DesktopController) {
	useEffect(() => {
		last = "keys";
		/** The mouse button is held: nothing moves, and a key (Escape in a drag) belongs to what is being done with it. */
		let down = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		/** Returns whether the keyboard had to move, and did. */
		const goHome = () => {
			const id = store.getState().focused;
			const frame = id && document.querySelector(`[data-wm-id="${id}"]`);
			if (last !== "mouse" || down || !id || !frame || coverUp()) return false;
			if (atHome(document.activeElement, frame)) return false;
			focusWindow(id);
			return frame.contains(document.activeElement);
		};
		// Once the event has done its work: what it opens, closes or moves is there by then.
		const later = () => {
			timer ??= setTimeout(() => {
				timer = undefined;
				if (!textSelected()) goHome();
			});
		};
		const press = (event: PointerEvent) => {
			last = ["touch", "pen"].includes(event.pointerType) ? "touch" : "mouse";
			down = last === "mouse";
		};
		const release = () => {
			down = false;
			later();
		};
		const key = (event: KeyboardEvent) => {
			// A modifier says nothing yet, and a copy is of what is selected.
			const copy =
				(event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c";
			if (down || MODIFIERS.includes(event.key) || (copy && textSelected()))
				return;
			const moved = goHome();
			last = "keys";
			if (!moved) return;
			// The key was on its way to where the mouse had left the keyboard. A terminal and the desktop's own keys go by where
			// it arrives, so it is sent again; what it types follows the focus by itself.
			event.stopImmediatePropagation();
			const again = new KeyboardEvent(event.type, event);
			if (!focusedElement()?.dispatchEvent(again)) event.preventDefault();
		};
		// The browser's own drag (a file, a link) cancels the pointer and ends with `dragend`: the button is down until then.
		const releases = ["pointerup", "dragend"] as const;
		window.addEventListener("pointerdown", press, true);
		for (const type of releases) window.addEventListener(type, release, true);
		// A menu that closes puts the keyboard on its button a moment after the click.
		window.addEventListener("focusin", later, true);
		window.addEventListener("keydown", key, true);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("pointerdown", press, true);
			for (const type of releases)
				window.removeEventListener(type, release, true);
			window.removeEventListener("focusin", later, true);
			window.removeEventListener("keydown", key, true);
		};
	}, [store]);
}

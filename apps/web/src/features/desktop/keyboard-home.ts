import { useEffect } from "react";
import { coverUp } from "@/lib/signed-out";
import { focusWindow } from "./arrow-focus";
import { isTyping } from "./keyboard";
import type { DesktopController } from "./store";

/** What is open on top of the windows and has the keyboard while it is: menus, lists, dialogs, all desktops. */
const OVERLAYS = "[role='dialog'], [role='menu'], [role='listbox']";

/** Whether the keyboard may stay where it is, with `frame` the window that looks focused. */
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

/**
 * After anything done with the mouse the keyboard is in the window that looks focused, where the user was last typing
 * in it (WindowFrame keeps that place). One rule for the title bar, the desktops' numbers, drops, menus, the layouts,
 * all desktops and the Dock. Someone who uses the keys stays where they are, and a finger too (no on-screen keyboard
 * out of nowhere).
 */
export function useKeyboardHome({ store }: DesktopController) {
	useEffect(() => {
		let mouse = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = () => {
			timer = undefined;
			const id = store.getState().focused;
			const frame = id && document.querySelector(`[data-wm-id="${id}"]`);
			if (!mouse || !id || !frame || coverUp()) return;
			if (!atHome(document.activeElement, frame)) focusWindow(id);
		};
		// Once the event has done its work: what it opens, closes or moves is there by then.
		const later = () => {
			if (mouse) timer ??= setTimeout(settle);
		};
		const pointer = (event: PointerEvent) => {
			mouse = event.pointerType !== "touch" && event.pointerType !== "pen";
			// Not on the press: what it starts (a drag, a menu) is still to come.
			if (event.type !== "pointerdown") later();
		};
		const keys = () => {
			mouse = false;
		};
		const pointers = ["pointerdown", "pointerup", "pointercancel"] as const;
		// `focusin` and `focusout`: a menu that closes hands the keyboard on a moment after the click.
		const others = ["click", "focusin", "focusout"] as const;
		for (const type of pointers) window.addEventListener(type, pointer, true);
		for (const type of others) window.addEventListener(type, later, true);
		window.addEventListener("keydown", keys, true);
		return () => {
			clearTimeout(timer);
			for (const type of pointers)
				window.removeEventListener(type, pointer, true);
			for (const type of others) window.removeEventListener(type, later, true);
			window.removeEventListener("keydown", keys, true);
		};
	}, [store]);
}

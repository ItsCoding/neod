import { useEffect, useRef } from "react";
import type { TerminalCommand } from "@/features/terminal/commands";
import { coverUp } from "@/lib/signed-out";
import { BUILTIN_APPS } from "./builtin-apps";

/** The desktop keyboard model (spec 3.4, 9.7, 9.10): a pure matcher, the Ctrl+Alt release tracker and the document listener. */

export type Platform = "mac" | "other";

export type ShortcutAction =
	| { type: "launcher" }
	| { type: "shortcuts" }
	| { type: "drawer" }
	| { type: "close" }
	| { type: "minimize" }
	| { type: "zoom" }
	| { type: "tile"; zone: "left" | "right" }
	/** The layouts of the front window. */
	| { type: "layouts" }
	/** The desktop to the left or right. */
	| { type: "desk"; dir: 1 | -1 }
	/** The overview of all desktops, opened or closed. */
	| { type: "overview"; open: boolean }
	| { type: "cycle"; dir: 1 | -1 }
	| { type: "dock"; index: number }
	| { type: "fullscreen" }
	/** "G" then a letter: open or focus that app (`app` is a built-in app id). */
	| { type: "go"; app: string }
	/** A tab command of the focused Terminal window (card 14, 3.6); with another window in front the key is not ours. */
	| { type: "terminal"; command: TerminalCommand };

/** The Terminal's chords by `code`: the desktop's Alt+Shift family, so a shell keeps Ctrl and Alt+letter. */
const TERMINAL_KEYS: Readonly<Record<string, TerminalCommand>> = {
	KeyT: "new",
	KeyP: "picker",
	BracketRight: "next",
	BracketLeft: "previous",
	PageDown: "move-right",
	PageUp: "move-left",
	KeyU: "undock",
	KeyX: "close",
};

/** The parts of a KeyboardEvent the matcher reads (so tests do not need DOM events). */
export type KeyLike = {
	key: string;
	code: string;
	altKey: boolean;
	shiftKey: boolean;
	ctrlKey: boolean;
	metaKey: boolean;
	/** Focus is in a text field: plain keys such as "/" are typing, not shortcuts. */
	typing?: boolean;
	/** Focus is inside a terminal (see `inTerminal`). */
	terminal?: boolean;
	/**
	 * Option or Alt with the arrows means something where the focus is (a text field, a list that reorders, a menu or a
	 * dialog): the desktop keys stay away.
	 */
	keepArrows?: boolean;
};

export function detectPlatform(): Platform {
	const nav = typeof navigator === "undefined" ? undefined : navigator;
	return /Mac|iPhone|iPad/.test(nav?.platform ?? "") ? "mac" : "other";
}

/**
 * Maps a key press to a window manager action, or null when the key is not ours. Only these chords are
 * taken, so a focused terminal or console still receives every other key. The Alt+Shift chords match on
 * `code` because Option+letter produces other characters on a Mac.
 */
export function matchShortcut(
	event: KeyLike,
	platform: Platform,
): ShortcutAction | null {
	const mod = platform === "mac" ? event.metaKey : event.ctrlKey;
	const otherMod = platform === "mac" ? event.ctrlKey : event.metaKey;

	if (mod && !event.altKey && !event.shiftKey && !otherMod) {
		// Not in a terminal off the Mac: Ctrl+K is readline's kill-line there (the launcher stays one click away).
		if (
			event.key.toLowerCase() === "k" &&
			!(event.terminal && platform !== "mac")
		) {
			return { type: "launcher" };
		}
		return null;
	}
	if (event.ctrlKey || event.metaKey) return null;

	if (event.altKey && event.shiftKey) {
		switch (event.code) {
			case "KeyW":
				return { type: "close" };
			case "KeyM":
				return { type: "minimize" };
			case "ArrowUp":
				return { type: "zoom" };
			case "ArrowLeft":
				return { type: "tile", zone: "left" };
			case "ArrowRight":
				return { type: "tile", zone: "right" };
			case "KeyA":
				return { type: "drawer" };
			case "KeyS":
				return { type: "layouts" };
			case "KeyF":
				return { type: "fullscreen" };
			case "Backquote":
				return { type: "cycle", dir: -1 };
		}
		const digit = /^Digit([1-9])$/.exec(event.code);
		if (digit) return { type: "dock", index: Number(digit[1]) - 1 };
		const command = TERMINAL_KEYS[event.code];
		if (command) return { type: "terminal", command };
		return null;
	}
	if (event.altKey && !event.shiftKey && event.code === "Backquote") {
		return { type: "cycle", dir: 1 };
	}
	if (event.altKey && !event.shiftKey && !event.keepArrows && !event.terminal) {
		if (event.code === "ArrowLeft") return { type: "desk", dir: -1 };
		if (event.code === "ArrowRight") return { type: "desk", dir: 1 };
		if (event.code === "ArrowUp") return { type: "overview", open: true };
		if (event.code === "ArrowDown") return { type: "overview", open: false };
	}
	if (event.altKey || event.shiftKey) {
		// "?" is typed with Shift on most layouts.
		if (!event.altKey && event.key === "?" && !event.typing) {
			return { type: "shortcuts" };
		}
		return null;
	}
	if (!event.typing && event.key === "/") return { type: "launcher" };
	return null;
}

/**
 * The letter after "G" and the built-in app it opens, generated from the registry (each app says its own `goKey`), so a new
 * app is in the shortcut list the day it is in the Dock (P-48).
 */
export const GO_KEYS: Readonly<Record<string, string>> = Object.fromEntries(
	BUILTIN_APPS.flatMap((app) => (app.goKey ? [[app.goKey, app.id]] : [])),
);

/** How long a "G" waits for its letter. */
export const GO_CHORD_MS = 1000;

/**
 * "G" then a letter. Plain keys only (no modifier), never while typing or with a dialog or menu open (`typing` covers both,
 * as for "/"). `feed` answers the app id when a letter completes the chord; the G itself is not swallowed.
 */
export function createGoChord() {
	let at: number | null = null;
	return {
		feed(event: KeyLike, now: number): string | null {
			if (event.typing || event.ctrlKey || event.metaKey || event.altKey) {
				// Only a plain key can continue a chord; typing, or a chord of another kind, forgets it.
				at = null;
				return null;
			}
			const key = event.key.toLowerCase();
			if (at !== null && now - at < GO_CHORD_MS) {
				at = null;
				return GO_KEYS[key] ?? null;
			}
			at = key === "g" ? now : null;
			return null;
		},
	};
}

/**
 * Detects the keyboard-capture release gesture: Ctrl and Alt pressed and released together with no other key in
 * between. `keyUp` returns true on the keyup that completes the gesture.
 */
export function createReleaseTracker() {
	let ctrl = false;
	let alt = false;
	// Another key was pressed while Ctrl or Alt was down: not the gesture.
	let dirty = false;
	return {
		keyDown(event: { key: string }) {
			if (event.key === "Control") ctrl = true;
			else if (event.key === "Alt") alt = true;
			else if (ctrl || alt) dirty = true;
		},
		keyUp(event: { key: string }): boolean {
			const modifier = event.key === "Control" || event.key === "Alt";
			const fire = modifier && ctrl && alt && !dirty;
			if (event.key === "Control") ctrl = false;
			else if (event.key === "Alt") alt = false;
			// Fires once per gesture, not again for the second modifier going up.
			if (fire) dirty = true;
			if (!ctrl && !alt) dirty = false;
			return fire;
		},
		reset() {
			ctrl = false;
			alt = false;
			dirty = false;
		},
	};
}

const TYPING = /^(INPUT|TEXTAREA|SELECT)$/;

/** Where the key really went: the event of an element in a shadow tree is told to the document as the host's. */
const targetOf = (event: Event) => event.composedPath?.()[0] ?? event.target;

/** Option or Alt with the arrows belongs to what has the focus (see `KeyLike.keepArrows`). */
export function keepsArrows(target: EventTarget | null): boolean {
	const el = target as HTMLElement | null;
	if (isTyping(el)) return true;
	if (
		el?.closest?.(
			// The offer of the other windows lets them through: it has the focus right after a window was placed by keys.
			"[data-wm-alt-keys], [role='dialog']:not(.wm-ov, .wm-assist), [role='menu']",
		)
	)
		return true;
	// A menu or a dialog over the whole desktop has the keyboard even while the focus is elsewhere; a window's own dialog
	// does not, nor does the overview of the desktops.
	return [...document.querySelectorAll("[role='dialog'], [role='menu']")].some(
		(found) =>
			!found.closest(".wm-win") && !found.matches(".wm-ov, .wm-assist"),
	);
}

/** The element that has the keyboard, also inside a shadow tree. */
export function focusedElement(): Element | null {
	let el = document.activeElement;
	while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
	return el;
}

export function isTyping(target: EventTarget | null): boolean {
	const el = target as HTMLElement | null;
	if (!el?.tagName) return false;
	// A VM screen (noVNC listens on its canvas) marks itself: plain keys such as "/" belong to the guest.
	return (
		TYPING.test(el.tagName) ||
		el.isContentEditable ||
		el.closest?.("[data-wm-raw-keys]") != null
	);
}

/** Focus is in a terminal (xterm): Ctrl+K is the shell's kill-line there on Linux and Windows. */
export function inTerminal(target: EventTarget | null): boolean {
	const el = target as HTMLElement | null;
	return el?.closest?.(".xterm") != null;
}

/**
 * One capture-phase `keydown` listener on the document. A match runs `onAction` and swallows the event, so
 * it never reaches a terminal or console; everything else passes. While `capture()` says a window captures
 * the keyboard nothing is taken, and `onRelease` fires on the Ctrl+Alt gesture.
 */
export function useDesktopKeyboard(options: {
	platform?: Platform;
	capture: () => boolean;
	onAction: (action: ShortcutAction) => void;
	onRelease: () => void;
	/** A dialog or menu is open somewhere: plain keys (/ and ?) are left alone. */
	overlayOpen?: () => boolean;
	/** False: the key is not ours right now, and stays with the browser (Alt and the arrows are its Back and Forward). */
	accepts?: (action: ShortcutAction) => boolean;
}) {
	const latest = useRef(options);
	latest.current = options;
	useEffect(() => {
		const tracker = createReleaseTracker();
		const goChord = createGoChord();
		const onKeyDown = (event: KeyboardEvent) => {
			// The sign-in over the desktop has the keys (they come from its own fields): no shortcut acts behind it.
			if (coverUp()) return;
			const o = latest.current;
			if (o.capture()) {
				tracker.keyDown(event);
				return;
			}
			const target = targetOf(event);
			// On a desktop's number the window behind looks focused: no letter acts from there.
			const typing =
				isTyping(target) ||
				(target as Element | null)?.closest?.("[data-desk-switch]") != null ||
				(o.overlayOpen?.() ?? false);
			const like: KeyLike = {
				key: event.key,
				code: event.code,
				altKey: event.altKey,
				shiftKey: event.shiftKey,
				ctrlKey: event.ctrlKey,
				metaKey: event.metaKey,
				typing,
				terminal: inTerminal(target),
				keepArrows: event.altKey && keepsArrows(target),
			};
			const found = matchShortcut(like, o.platform ?? detectPlatform());
			// "G" then a letter. A lone G, and a letter without a G before it, are passed on untouched.
			const app = found ? null : goChord.feed(like, Date.now());
			const action: ShortcutAction | null =
				found ?? (app ? { type: "go", app } : null);
			if (!action || o.accepts?.(action) === false) return;
			event.preventDefault();
			event.stopPropagation();
			// A held "new session" or "choose where" key acts once. Its repeats are taken all the same: no shell gets them.
			if (
				event.repeat &&
				action.type === "terminal" &&
				(action.command === "new" || action.command === "picker")
			)
				return;
			o.onAction(action);
		};
		const onKeyUp = (event: KeyboardEvent) => {
			if (coverUp()) return;
			const o = latest.current;
			if (!o.capture()) {
				tracker.reset();
				return;
			}
			if (tracker.keyUp(event)) o.onRelease();
		};
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("keyup", onKeyUp, true);
		return () => {
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("keyup", onKeyUp, true);
		};
	}, []);
}

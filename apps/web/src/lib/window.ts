/**
 * What a page may ask of the window it runs in (Desktop view). The classic view has no window: `WindowContext` is
 * null there, `useWindow()` returns null and every helper below is a no-op, so pages call them unconditionally or
 * guard on `useWindow()` where the behaviour differs. The Desktop's `WindowFrame` provides the context; nothing else
 * of the desktop is imported by pages.
 */
import { createContext, useContext, useEffect, useId } from "react";
import { AppHostContext } from "@/features/native/app-host";
import { PhoneAppContext } from "@/features/native/phone-app-context";

export type WindowApi = {
	id: string;
	/** Window identity (`machine:web01`); see `windowKeyOf` in `pages.tsx`. */
	key: string;
	/** The window has the focus (raised, last clicked). */
	focused: boolean;
	close(): void;
	setTitle(title: string): void;
	/** Count on the Dock icon; null clears it. */
	setBadge(count: number | null): void;
	/** Hides the title bar (a hover strip reveals it): the console's "Fill window" (spec 9.7). */
	setChromeless(on: boolean): void;
	/** Forward every key, the window manager's chords included, to the page (spec 9.7). Released by Ctrl+Alt. */
	setKeyboardCapture(on: boolean): void;
	/** Closing asks "Close anyway?" while a message is set (spec 9.1); use `useWindowCloseGuard`. */
	setCloseGuard(message: string | null): void;
	/**
	 * Runs `guard` before the window closes (button, shortcut, `close()`); resolving false keeps the window. For a page that
	 * needs its own question with more than "Close anyway?" (the VS Code window asks whether to stop its server). Returns the
	 * function that removes it. Absent in the classic view and in tests that do not need it.
	 */
	registerCloseGuard?(guard: () => Promise<boolean>): () => void;
	/**
	 * This window is the one that shows `href`: the window of a native app holds every screen of the app, so going to another
	 * screen of it is a REPLACE inside the window, not a hand-over to another window. Absent in the classic view and in tests.
	 */
	holdsHref?(href: string): boolean;
	/** Browser full screen of the window frame (spec 9.7), so the window's own dialogs and menus stay visible. */
	toggleFullscreen(): void;
};

export type WindowContextValue = {
	window: WindowApi;
	/** False while the window is minimized or the browser tab is hidden. */
	visible: boolean;
	/** The window frame is in browser full screen. */
	fullscreen?: boolean;
	/** The window captures the keyboard (`setKeyboardCapture`); the Ctrl+Alt gesture and a click outside release it. */
	captured?: boolean;
};

/** Null in the classic view. */
export const WindowContext = createContext<WindowContextValue | null>(null);

/** The window the page runs in, or null in the classic view. */
export function useWindow(): WindowApi | null {
	return useContext(WindowContext)?.window ?? null;
}

/** True in the classic view; false while the window is minimized or the browser tab is hidden. Streams and polling gate on it. */
export function useWindowVisible(): boolean {
	const windowVisible = useContext(WindowContext)?.visible;
	const hostVisible = useContext(AppHostContext)?.visible;
	return windowVisible ?? hostVisible ?? true;
}

/** True while the window captures the keyboard (always false in the classic view). */
export function useWindowKeyboardCaptured(): boolean {
	return useContext(WindowContext)?.captured ?? false;
}

/** True while the window frame is in browser full screen (always false in the classic view). */
export function useWindowFullscreen(): boolean {
	return useContext(WindowContext)?.fullscreen ?? false;
}

/**
 * What a tap on the dock icon of the app in front, which goes to the app's root, does to a screen with unsaved work:
 * `loses` it (the shell refuses the tap and says why), the screen `asks` before it lets go (Files), or it is `safe` there
 * (the root is the same page, as in the Assistant). Say `loses` when in doubt.
 */
export type Leaving = "loses" | "asks" | "safe";

/**
 * While `unsaved`, the phone shell does not drop the app this page is in (it keeps only the last six mounted). For text or
 * an upload that would be lost with the page; a no-op outside the phone shell.
 */
export function useKeepMounted(
	unsaved: boolean,
	leaving: Leaving = "loses",
): void {

	const keepMounted = useContext(PhoneAppContext)?.keepMounted;
	useEffect(
		() => (unsaved ? keepMounted?.(leaving) : undefined),
		[unsaved, leaving, keepMounted],
	);
}

/**
 * While `message` is not null, closing the window (button, shortcut, `close()`) asks for confirmation first, and the phone
 * shell keeps the app mounted. Pass null when there is nothing to lose.
 */
export function useWindowCloseGuard(
	message: string | null,
	leaving?: Leaving,
): void {
	const win = useWindow();
	const winId = win?.id;
	const setCloseGuard = win?.setCloseGuard;
	const token = useId();
	useKeepMounted(message !== null, leaving);
	useEffect(() => {
		if (!setCloseGuard || winId === undefined) return;
		// The window has one guard slot; every guard of the window is kept here and the slot gets the first message, so a
		// page with nothing to lose never clears the question of another (m-1).
		const mine = guardsOf(winId);
		if (message) mine.set(token, message);
		else mine.delete(token);
		setCloseGuard(first(mine));
		return () => {
			mine.delete(token);
			setCloseGuard(first(mine));
			if (mine.size === 0) guards.delete(winId);
		};
	}, [setCloseGuard, winId, token, message]);
}

const guards = new Map<string, Map<string, string>>();
function guardsOf(winId: string) {
	const known = guards.get(winId);
	if (known) return known;
	const created = new Map<string, string>();
	guards.set(winId, created);
	return created;
}
const first = (mine: Map<string, string>) => mine.values().next().value ?? null;

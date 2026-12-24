/**
 * Whether the neo window is idle: in the background (hidden tab, minimised) or without focus. An idle window keeps nothing
 * moving: `html[data-idle]` ends every CSS animation (styles/overrides.css: entry animations jump to their final state so
 * nothing stays invisible, loops stop), and the decorative requestAnimationFrame loops (the globe) stop until the window is
 * focused again. Chrome keeps compositing a window that is still visible but behind another one (YouTube beside neo), so an
 * animation left running there costs the GPU process for nothing.
 *
 * On a phone or a touch-only PWA only a hidden page is idle: one app is on screen at a time there, "visible but unfocused"
 * does not exist, and `document.hasFocus()` is not reliable in a web view.
 */

type Listener = (idle: boolean) => void;

/** How often the focus is re-asked while it sits inside an iframe (a web app in a window), where the parent gets no events. */
const IFRAME_POLL_MS = 1000;

const listeners = new Set<Listener>();
let idle = false;
let stop: (() => void) | undefined;

/** Whether the window is idle now (false until `startIdleWatch` ran). */
export function isIdle(): boolean {
	return idle;
}

/** Calls `listener` when idle changes (not for the current value); returns the unsubscribe. */
export function onIdleChange(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** A phone or tablet used by touch alone (also an iOS home-screen app): focus says nothing there. */
export function isTouchOnly(win: Window = window): boolean {
	const mq = (q: string) => win.matchMedia?.(q).matches ?? false;
	const standalone = (win.navigator as { standalone?: boolean }).standalone;
	return (
		standalone === true ||
		(mq("(pointer: coarse)") && !mq("(any-pointer: fine)"))
	);
}

function compute(doc: Document, touchOnly: boolean): boolean {
	if (doc.visibilityState === "hidden") return true;
	return !touchOnly && !doc.hasFocus();
}

function set(doc: Document, next: boolean): void {
	const root = doc.documentElement;
	if (root.hasAttribute("data-idle") !== next) {
		if (next) root.setAttribute("data-idle", "");
		else root.removeAttribute("data-idle");
	}
	if (next === idle) return;
	idle = next;
	for (const listener of [...listeners]) listener(next);
}

/**
 * Starts following focus and visibility: sets `data-idle` on the root element while the window is in the background or
 * unfocused, and removes it again on focus. Idempotent; returns the stop function (which leaves the window not idle).
 */
export function startIdleWatch(
	win: Window = window,
	doc: Document = document,
): () => void {
	if (stop) return stop;
	// Asked again when the pointer changes: a mouse or a keyboard cover plugged into a tablet, or taken away.
	let touchOnly = isTouchOnly(win);
	const pointers = ["(pointer: coarse)", "(any-pointer: fine)"]
		.map((query) => win.matchMedia?.(query))
		.filter((list) => list !== undefined);
	const onPointerChange = () => {
		touchOnly = isTouchOnly(win);
		update();
	};
	let poll: ReturnType<typeof setInterval> | undefined;
	// A blur whose focus moved into an iframe leaves the document focused (ask, do not assume), and from then on the parent
	// gets no event when the user leaves the browser or comes back: while an iframe holds the focus, ask once per second.
	let active = true;
	const syncPoll = () => {
		const inFrame =
			active && !touchOnly && doc.activeElement?.tagName === "IFRAME";
		if (inFrame && poll === undefined)
			poll = setInterval(update, IFRAME_POLL_MS);
		else if (!inFrame && poll !== undefined) {
			clearInterval(poll);
			poll = undefined;
		}
	};
	function update() {
		set(doc, compute(doc, touchOnly));
		syncPoll();
	}
	// the iframe becomes `activeElement` only after the parent's blur event ran: look again right after it
	const onBlur = () => {
		update();
		setTimeout(syncPoll, 0);
	};
	win.addEventListener("focus", update);
	win.addEventListener("blur", onBlur);
	win.addEventListener("pageshow", update);
	doc.addEventListener("visibilitychange", update);
	for (const list of pointers)
		list.addEventListener?.("change", onPointerChange);
	update();
	stop = () => {
		win.removeEventListener("focus", update);
		win.removeEventListener("blur", onBlur);
		win.removeEventListener("pageshow", update);
		doc.removeEventListener("visibilitychange", update);
		for (const list of pointers)
			list.removeEventListener?.("change", onPointerChange);
		active = false;
		if (poll !== undefined) clearInterval(poll);
		poll = undefined;
		set(doc, false);
		stop = undefined;
	};
	return stop;
}

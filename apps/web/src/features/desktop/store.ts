import type { AppRef } from "@neo/shared";
import { useRef, useSyncExternalStore } from "react";
import type { SnapTarget } from "./geometry";
import type { LayoutId } from "./layouts";
import { DEFAULT_PREFS, type DesktopPrefs, savePrefs } from "./prefs";
import {
	type Action,
	canOpen,
	createInitialState,
	type OpenInput,
	reduce,
} from "./reducer";
import type { DeskId, DesktopState, Rect, Win, WinId } from "./types";
import {
	DEFAULT_WINDOW_OPTIONS,
	saveWindowOptions,
	type WindowOptions,
} from "./window-options";

/** A tiny external store (spec 3.1): read with `useSyncExternalStore` and per-window selectors. */
export type Store<S, A> = {
	getState(): S;
	dispatch(action: A): void;
	subscribe(listener: () => void): () => void;
};

export type DesktopStore = Store<DesktopState, Action>;

export function createDesktopStore(
	initial: DesktopState = createInitialState(),
): DesktopStore {
	let state = initial;
	const listeners = new Set<() => void>();
	return {
		getState: () => state,
		dispatch(action) {
			const next = reduce(state, action);
			if (next === state) return;
			state = next;
			for (const listener of [...listeners]) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

/** One observable value (drag state, keyboard capture, pins). */
export type Signal<T> = {
	get(): T;
	set(next: T): void;
	subscribe(listener: () => void): () => void;
};

export function createSignal<T>(initial: T): Signal<T> {
	let value = initial;
	const listeners = new Set<() => void>();
	return {
		get: () => value,
		set(next) {
			if (Object.is(next, value)) return;
			value = next;
			for (const listener of [...listeners]) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

/** Return false to keep the window open (unsaved work); async guards may show a confirm first. */
export type CloseGuard = () => boolean | Promise<boolean>;

export type DragUi = {
	dragging: boolean;
	snap: Rect | null;
	/** The bar of layouts while a window is moved: open or a closed pill, and the place under the pointer. */
	bar?: { open: boolean; hit: SnapTarget | null } | null;
	/** A window or a Dock icon is carried: the Dock shows itself, and `over` is the desktop number under the pointer. */
	moving?: boolean;
	over?: DeskId | null;
};

/** The layout picker of one window; `focus` moves the keyboard into it (opened by key or menu, not by pointing). */
export type PickerUi = {
	id: WinId;
	focus: boolean;
	hover: boolean;
	/** What had the keyboard when it opened: someone who was typing there gets it back with the choice. */
	from: Element | null;
	/** Opened by keys: Escape goes back to the green button. Right click, holding: into the window. */
	byKeys: boolean;
};

/** "Which window goes here?": the layout just used, and the windows that have their place. */
export type Assist = {
	layout: LayoutId;
	placed: readonly WinId[];
	/** Started by keys: the first card takes the focus. */
	keyboard: boolean;
	/** The windows there were; any change of the set ends the offer. */
	windows: string;
};

/** Everything the window manager UI needs: the reducer store, transient UI signals and the actions with side effects. */
export type DesktopController = {
	store: DesktopStore;
	/** A drag or resize is running (iframes ignore the pointer) and the snap preview, if any. */
	drag: Signal<DragUi>;
	/** The open layout picker, or null. */
	picker: Signal<PickerUi | null>;
	/** The running offer of other windows, or null. */
	assist: Signal<Assist | null>;
	/** The overview of all desktops is open. */
	overview: Signal<boolean>;
	/** A short message of the desktop (a window moved, a desktop closed), shown by the shell. */
	notify(text: string, action?: { label: string; onClick: () => void }): void;
	/** Who shows them; the shell sets it. */
	onNotify?: DesktopController["notify"];
	/** The window switches kept in this browser. */
	options: Signal<WindowOptions>;
	setOptions(next: WindowOptions): void;
	/** The window that captures the keyboard (every key goes to it, window manager chords included), or null. */
	capture: Signal<WinId | null>;
	/** Pinned app refs in Dock order (`builtin:docker`, `svc:<routeId>`, `app:<id>`): the server's `placement.dock`. */
	pins: Signal<readonly string[]>;
	/** Pins the Dock to these refs and hands the change to the server like any preference. */
	setPins(next: readonly string[]): void;
	/** Opens or focuses a window; null when the window limit stopped it. */
	open(input: OpenInput): WinId | null;
	/** Runs the window's close guards; closes it unless one says no. Resolves to whether it closed. */
	requestClose(id: WinId): Promise<boolean>;
	/** Asks the close guards of every window, as a close would, but closes nothing (leaving the page). False: one said no. */
	confirmLeave(): Promise<boolean>;
	/** Closes a window without asking: a wizard that handed over to another window, a window whose page is gone. */
	forceClose(id: WinId): void;
	/** Registers a close guard for a window; returns the unregister function. */
	registerCloseGuard(id: WinId, guard: CloseGuard): () => void;
	/** The desktop preferences: the server's, mirrored in localStorage for the first paint (spec 9.8). */
	prefs: Signal<DesktopPrefs>;
	/** Text for the polite live region ("Notes opened"); every call is announced, also repeated text. */
	live: Signal<{ n: number; text: string }>;
	announce(text: string): void;
	/** Changes the preferences now, keeps the mirror in localStorage and hands the change to `onPrefsChange` (the server). */
	setPrefs(next: DesktopPrefs): void;
	/** Called when `open` was refused because of the window limit. */
	onLimit?: () => void;
};

export function createController(options: {
	store?: DesktopStore;
	pins?: readonly string[];
	prefs?: DesktopPrefs;
	windowOptions?: WindowOptions;
	/** Where `setPrefs` persists; none in tests that do not care. */
	storage?: Pick<Storage, "setItem">;
	/** Called with every change made through `setPrefs` (not with values that arrive from the server). */
	onPrefsChange?: (next: DesktopPrefs) => void;
	onLimit?: () => void;
}): DesktopController {
	const store = options.store ?? createDesktopStore();
	const guards = new Map<WinId, Set<CloseGuard>>();
	const controller: DesktopController = {
		store,
		drag: createSignal<DragUi>({ dragging: false, snap: null }),
		picker: createSignal<PickerUi | null>(null),
		assist: createSignal<Assist | null>(null),
		overview: createSignal(false),
		notify(text, action) {
			controller.onNotify?.(text, action);
		},
		options: createSignal(options.windowOptions ?? DEFAULT_WINDOW_OPTIONS),
		setOptions(next) {
			controller.options.set(next);
			if (options.storage) saveWindowOptions(options.storage, next);
		},
		capture: createSignal<WinId | null>(null),
		pins: createSignal<readonly string[]>(options.pins ?? []),
		prefs: createSignal<DesktopPrefs>(options.prefs ?? DEFAULT_PREFS),
		live: createSignal({ n: 0, text: "" }),
		onLimit: options.onLimit,
		open(input) {
			const before = store.getState();
			if (!canOpen(before, input)) {
				controller.onLimit?.();
				return null;
			}
			store.dispatch({ type: "open", input });
			return store.getState().focused;
		},
		async requestClose(id) {
			for (const guard of [...(guards.get(id) ?? [])]) {
				if ((await guard()) === false) return false;
			}
			guards.delete(id);
			if (controller.capture.get() === id) controller.capture.set(null);
			store.dispatch({ type: "close", id });
			return true;
		},
		async confirmLeave() {
			for (const set of [...guards.values()]) {
				for (const guard of [...set]) {
					if ((await guard()) === false) return false;
				}
			}
			return true;
		},
		forceClose(id) {
			guards.delete(id);
			if (controller.capture.get() === id) controller.capture.set(null);
			store.dispatch({ type: "close", id });
		},
		registerCloseGuard(id, guard) {
			const set = guards.get(id) ?? new Set<CloseGuard>();
			set.add(guard);
			guards.set(id, set);
			return () => {
				set.delete(guard);
			};
		},
		announce(text) {
			controller.live.set({ n: controller.live.get().n + 1, text });
		},
		setPrefs(next) {
			controller.prefs.set(next);
			if (options.storage) savePrefs(options.storage, next);
			options.onPrefsChange?.(next);
		},
		setPins(next) {
			// A bare id is a built-in app; the server's list holds refs only, at most 24.
			const refs = next
				.map((pin) => (pin.includes(":") ? pin : `builtin:${pin}`))
				.slice(0, 24);
			controller.pins.set(refs);
			const prefs = controller.prefs.get();
			controller.setPrefs({
				...prefs,
				placement: { ...prefs.placement, dock: refs as AppRef[] },
			});
		},
	};
	return controller;
}

/** Sets the preferences the way every Add app entry point must: the Dock reads its pin list, which follows `placement.dock`. */
export function applyPrefs(
	controller: DesktopController,
	next: DesktopPrefs,
): void {
	if (
		JSON.stringify(next.placement.dock) !==
		JSON.stringify(controller.pins.get())
	)
		controller.pins.set(next.placement.dock);
	controller.setPrefs(next);
}

/** Subscribes to a slice of the state. `select` must return a stable value (state parts keep their identity until they change). */
export function useStoreSelector<T>(
	store: Pick<DesktopStore, "getState" | "subscribe">,
	select: (state: DesktopState) => T,
	isEqual: (a: T, b: T) => boolean = Object.is,
): T {
	const cache = useRef<{ state: DesktopState; value: T } | null>(null);
	const read = () => {
		const state = store.getState();
		const cached = cache.current;
		if (cached && cached.state === state) return cached.value;
		const value = select(state);
		// A derived value that is equal to the last one keeps its identity, so the component does not re-render.
		if (cached && isEqual(cached.value, value)) {
			cached.state = state;
			return cached.value;
		}
		cache.current = { state, value };
		return value;
	};
	return useSyncExternalStore(store.subscribe, read, read);
}

export const sameList = <T>(a: readonly T[], b: readonly T[]) =>
	a.length === b.length && a.every((item, i) => item === b[i]);

export function useSignal<T>(signal: Signal<T>): T {
	return useSyncExternalStore(signal.subscribe, signal.get, signal.get);
}

const chromeSignature = (win: Win) =>
	`${win.id}|${win.desk}|${win.app}|${win.title}|${win.href ?? ""}|${win.state}|${win.badge ?? ""}|${win.chromeless}`;

/**
 * The state as the Dock and the menu bar see it. It changes when windows open, close, minimize, retitle, change page (a
 * title is "App — Page") or change focus or order, but not when a window only moves or resizes (drags never re-render the
 * chrome).
 */
export function useChromeState(
	store: Pick<DesktopStore, "getState" | "subscribe">,
): DesktopState {
	return useStoreSelector(
		store,
		(s) => s,
		(a, b) =>
			a.focused === b.focused &&
			a.desk === b.desk &&
			sameList(a.desks, b.desks) &&
			sameList(a.order, b.order) &&
			sameList(
				Object.values(a.windows).map(chromeSignature),
				Object.values(b.windows).map(chromeSignature),
			),
	);
}

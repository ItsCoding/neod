import { cascade, clampRect, sameRect, zoneRect } from "./geometry";
import { placeRect, samePlace, ZONES } from "./layouts";
import {
	DEFAULT_MIN_SIZE,
	DEFAULT_SIZE,
	MAX_DESKS,
	MAX_WINDOWS,
} from "./limits";
import type {
	DeskId,
	DesktopState,
	Place,
	Rect,
	RestoreState,
	Size,
	TileZone,
	Win,
	WinId,
} from "./types";

/** The pure window manager reducer (spec 3.1). The store wraps it; nothing here touches the DOM. */

export type OpenInput = {
	app: string;
	key: string;
	href?: string | null;
	svc?: string | null;
	title: string;
	/** Single-instance apps focus the window with the same key; multi-instance apps always create one. Default true. */
	single?: boolean;
	size?: Size;
	min?: Size;
	/** Explicit bounds (restoring a layout); otherwise the window cascades. */
	bounds?: Rect;
};

export type Action =
	| { type: "open"; input: OpenInput }
	| { type: "focus"; id: WinId }
	| { type: "blur" }
	| { type: "close"; id: WinId }
	| { type: "minimize"; id: WinId }
	| { type: "toggleMaximize"; id: WinId }
	| { type: "tile"; id: WinId; zone: TileZone | "max" }
	/** Puts the window into a place of a layout (the picker, the drag bar, the edges); never takes it out again. */
	| { type: "snap"; id: WinId; place: Place }
	/** A moved shared border: several snapped windows change their places at once. */
	| { type: "places"; places: Readonly<Record<WinId, Place>> }
	| { type: "restore"; id: WinId }
	| { type: "moveTo"; id: WinId; bounds: Rect }
	| { type: "navigate"; id: WinId; href: string; key: string }
	| { type: "setTitle"; id: WinId; title: string }
	| { type: "setBadge"; id: WinId; badge: number | null }
	| { type: "setChromeless"; id: WinId; chromeless: boolean }
	| { type: "setSidebar"; id: WinId; open: boolean }
	| { type: "cycle"; dir: 1 | -1 }
	| { type: "viewport"; area: Rect }
	| { type: "bringAllToFront" }
	| { type: "gotoDesk"; desk: DeskId }
	| { type: "addDesk"; go: boolean }
	/** Closing a desktop closes no window: they move to its neighbour. */
	| { type: "removeDesk"; desk: DeskId }
	/** Windows move; the shown desktop stays. "new" appends a desktop for them. */
	| { type: "moveToDesk"; ids: readonly WinId[]; desk: DeskId | "new" }
	/** A dragged window takes the view along: it moves and its desktop is shown. */
	| { type: "carry"; id: WinId; desk: DeskId }
	| { type: "replace"; state: DesktopState };

export const EMPTY_AREA: Rect = { x: 0, y: 0, w: 1280, h: 720 };

export function createInitialState(area: Rect = EMPTY_AREA): DesktopState {
	return {
		v: 1,
		windows: {},
		order: [],
		focused: null,
		area,
		seq: 0,
		desks: [1],
		desk: 1,
		deskSeq: 1,
	};
}

const isShown = (win: Win | undefined): win is Win =>
	win !== undefined && win.state !== "minimized";

/** The top-most window of the shown desktop that is not minimized, optionally skipping one. */
export function topShown(state: DesktopState, skip?: WinId): WinId | null {
	for (let i = state.order.length - 1; i >= 0; i--) {
		const id = state.order[i];
		if (id === undefined || id === skip) continue;
		const win = state.windows[id];
		if (isShown(win) && win.desk === state.desk) return id;
	}
	return null;
}

function update(
	state: DesktopState,
	id: WinId,
	patch: Partial<Win>,
): DesktopState {
	const win = state.windows[id];
	if (!win) return state;
	return {
		...state,
		windows: { ...state.windows, [id]: { ...win, ...patch } },
	};
}

/** The window to the front of the z-order and focused (a minimized window is restored, its desktop is shown). */
function raise(state: DesktopState, id: WinId): DesktopState {
	const win = state.windows[id];
	if (!win) return state;
	const shown = win.desk === state.desk ? state : { ...state, desk: win.desk };
	const next =
		win.state === "minimized"
			? update(shown, id, { state: win.before, mountedOnce: true })
			: shown;
	if (next === state && state.focused === id && state.order.at(-1) === id) {
		return state;
	}
	const order = [...next.order.filter((other) => other !== id), id];
	return { ...next, order, focused: id };
}

/** Bounds of a window in the given display state, for the current area. */
function boundsFor(win: Win, area: Rect, display: RestoreState): Rect {
	if (display === "maximized") return zoneRect("max", area);
	if (display === "tiled" && win.tile) return placeRect(win.tile, area);
	return clampRect(win.bounds, area, win.min);
}

function makeWindow(state: DesktopState, input: OpenInput): Win {
	const min = input.min ?? DEFAULT_MIN_SIZE;
	const shown = Object.values(state.windows).filter(
		(win) => isShown(win) && win.desk === state.desk,
	).length;
	const bounds = input.bounds
		? clampRect(input.bounds, state.area, min)
		: cascade(shown, input.size ?? DEFAULT_SIZE, state.area, min);
	return {
		id: `w${state.seq + 1}`,
		app: input.app,
		key: input.key,
		href: input.href ?? null,
		svc: input.svc ?? null,
		title: input.title,
		bounds,
		min,
		state: "normal",
		before: "normal",
		tile: null,
		restore: null,
		mountedOnce: true,
		chromeless: false,
		sidebar: null,
		badge: null,
		desk: state.desk,
	};
}

/** The existing window `open` would focus, if any. */
export function findByKey(state: DesktopState, key: string): Win | undefined {
	return Object.values(state.windows).find((win) => win.key === key);
}

export function canOpen(state: DesktopState, input: OpenInput): boolean {
	if (input.single !== false && findByKey(state, input.key)) return true;
	return state.order.length < MAX_WINDOWS;
}

function open(state: DesktopState, input: OpenInput): DesktopState {
	if (input.single !== false) {
		const existing = findByKey(state, input.key);
		if (existing) {
			const next =
				input.href !== undefined && input.href !== existing.href
					? update(state, existing.id, { href: input.href })
					: state;
			return raise(next, existing.id);
		}
	}
	if (state.order.length >= MAX_WINDOWS) return state;
	const win = makeWindow(state, input);
	return {
		...state,
		windows: { ...state.windows, [win.id]: win },
		order: [...state.order, win.id],
		focused: win.id,
		seq: state.seq + 1,
	};
}

function close(state: DesktopState, id: WinId): DesktopState {
	if (!state.windows[id]) return state;
	const { [id]: _removed, ...windows } = state.windows;
	const order = state.order.filter((other) => other !== id);
	const next = { ...state, windows, order };
	// Focus moves to the next window in z-order, but only when the closed one had it.
	return {
		...next,
		focused: state.focused === id ? topShown(next) : state.focused,
	};
}

function minimize(state: DesktopState, id: WinId): DesktopState {
	const win = state.windows[id];
	if (!win || win.state === "minimized") return state;
	const before: RestoreState = win.state;
	const next = update(state, id, { state: "minimized", before });
	return {
		...next,
		focused: state.focused === id ? topShown(next) : state.focused,
	};
}

function toggleMaximize(state: DesktopState, id: WinId): DesktopState {
	const win = state.windows[id];
	if (!win) return state;
	if (win.state === "maximized") return restore(state, id);
	// A minimized window zooms from its restored state, and is shown.
	const base = win.state === "minimized" ? win.before : win.state;
	const restoreRect =
		base === "normal" ? win.bounds : (win.restore ?? win.bounds);
	const next = update(state, id, {
		state: "maximized",
		before: "normal",
		tile: null,
		restore: restoreRect,
		bounds: zoneRect("max", state.area),
		mountedOnce: true,
	});
	return raise(next, id);
}

function tile(
	state: DesktopState,
	id: WinId,
	zone: TileZone | "max",
): DesktopState {
	const win = state.windows[id];
	if (!win) return state;
	if (zone === "max")
		return win.state === "maximized" ? state : toggleMaximize(state, id);
	// Tiling a tile again takes it back out.
	if (win.state === "tiled" && samePlace(win.tile, ZONES[zone]))
		return restore(state, id);
	return snap(state, id, ZONES[zone]);
}

function snap(state: DesktopState, id: WinId, place: Place): DesktopState {
	const win = state.windows[id];
	if (!win) return state;
	const base = win.state === "minimized" ? win.before : win.state;
	const restoreRect =
		base === "normal" ? win.bounds : (win.restore ?? win.bounds);
	const next = update(state, id, {
		state: "tiled",
		before: "normal",
		tile: place,
		restore: restoreRect,
		bounds: placeRect(place, state.area),
		mountedOnce: true,
	});
	return raise(next, id);
}

/** New places for windows that are snapped already (a shared border moved): no z-order or focus change. */
function moveBorders(
	state: DesktopState,
	places: Readonly<Record<WinId, Place>>,
): DesktopState {
	let next = state;
	for (const [id, place] of Object.entries(places)) {
		const win = next.windows[id];
		if (win?.state !== "tiled" || samePlace(win.tile, place)) continue;
		next = update(next, id, {
			tile: place,
			bounds: placeRect(place, next.area),
		});
	}
	return next;
}

/** Back to a normal window at the bounds before maximize or tile (a minimized window is shown again). */
function restore(state: DesktopState, id: WinId): DesktopState {
	const win = state.windows[id];
	if (!win) return state;
	if (win.state === "minimized") return raise(state, id);
	if (win.state === "normal") return state;
	const bounds = clampRect(win.restore ?? win.bounds, state.area, win.min);
	return update(state, id, {
		state: "normal",
		before: "normal",
		tile: null,
		restore: null,
		bounds,
	});
}

function moveTo(state: DesktopState, id: WinId, bounds: Rect): DesktopState {
	const win = state.windows[id];
	if (!win) return state;
	const clamped = clampRect(bounds, state.area, win.min);
	// A manual move or resize makes any maximized or tiled window a normal one.
	if (
		win.state === "normal" &&
		sameRect(win.bounds, clamped) &&
		win.restore === null
	) {
		return state;
	}
	return update(state, id, {
		state: "normal",
		before: "normal",
		tile: null,
		restore: null,
		bounds: clamped,
	});
}

function cycle(state: DesktopState, dir: 1 | -1): DesktopState {
	// Cycling walks the shown windows by their opening order (stable ids), not by z-order, so repeated presses visit all.
	const ids = Object.values(state.windows)
		.filter((win) => isShown(win) && win.desk === state.desk)
		.map((win) => win.id)
		.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
	if (ids.length === 0) return state;
	const at = state.focused ? ids.indexOf(state.focused) : -1;
	const next =
		ids[(at + dir + ids.length * 2) % ids.length] ?? (ids[0] as WinId);
	return raise(state, next);
}

/** The shown desktop changes; its top window takes the focus. */
function show(state: DesktopState, desk: DeskId): DesktopState {
	if (desk === state.desk || !state.desks.includes(desk)) return state;
	const next = { ...state, desk };
	return { ...next, focused: topShown(next) };
}

function addDesk(state: DesktopState, go: boolean): DesktopState {
	if (state.desks.length >= MAX_DESKS) return state;
	const desk = state.deskSeq + 1;
	const next = { ...state, desks: [...state.desks, desk], deskSeq: desk };
	return go ? show(next, desk) : next;
}

function removeDesk(state: DesktopState, desk: DeskId): DesktopState {
	const at = state.desks.indexOf(desk);
	if (at < 0 || state.desks.length < 2) return state;
	// To the desktop on the left; the first one hands to the next.
	const heir = state.desks[at === 0 ? 1 : at - 1] as DeskId;
	const windows = Object.fromEntries(
		Object.entries(state.windows).map(([id, win]) => [
			id,
			win.desk === desk ? { ...win, desk: heir } : win,
		]),
	);
	const next = {
		...state,
		windows,
		desks: state.desks.filter((other) => other !== desk),
		desk: state.desk === desk ? heir : state.desk,
	};
	return { ...next, focused: topShown(next) };
}

function moveToDesk(
	state: DesktopState,
	ids: readonly WinId[],
	target: DeskId | "new",
): DesktopState {
	if (!ids.some((id) => state.windows[id])) return state;
	const base = target === "new" ? addDesk(state, false) : state;
	if (target === "new" && base === state) return state;
	const desk = target === "new" ? base.deskSeq : target;
	if (!base.desks.includes(desk)) return state;
	const moving = base.order.filter(
		(id) => ids.includes(id) && base.windows[id]?.desk !== desk,
	);
	if (moving.length === 0) return state;
	let next = base;
	for (const id of moving) next = update(next, id, { desk });
	// On top of what is there, in the order they had among themselves.
	next = {
		...next,
		order: [...next.order.filter((id) => !moving.includes(id)), ...moving],
	};
	return { ...next, focused: topShown(next) };
}

function carry(state: DesktopState, id: WinId, desk: DeskId): DesktopState {
	if (!state.windows[id] || !state.desks.includes(desk)) return state;
	return raise(update(state, id, { desk }), id);
}

function viewport(state: DesktopState, area: Rect): DesktopState {
	if (sameRect(state.area, area)) return state;
	const windows: Record<WinId, Win> = {};
	for (const win of Object.values(state.windows)) {
		const display = win.state === "minimized" ? win.before : win.state;
		windows[win.id] = {
			...win,
			bounds: boundsFor(win, area, display),
			restore: win.restore ? clampRect(win.restore, area, win.min) : null,
		};
	}
	return { ...state, area, windows };
}

export function reduce(state: DesktopState, action: Action): DesktopState {
	switch (action.type) {
		case "open":
			return open(state, action.input);
		case "focus":
			return raise(state, action.id);
		case "blur":
			return state.focused === null ? state : { ...state, focused: null };
		case "close":
			return close(state, action.id);
		case "minimize":
			return minimize(state, action.id);
		case "toggleMaximize":
			return toggleMaximize(state, action.id);
		case "tile":
			return tile(state, action.id, action.zone);
		case "snap":
			return snap(state, action.id, action.place);
		case "places":
			return moveBorders(state, action.places);
		case "restore":
			return restore(state, action.id);
		case "moveTo":
			return moveTo(state, action.id, action.bounds);
		case "navigate": {
			const win = state.windows[action.id];
			if (!win) return state;
			// Re-keying onto a key another window already has: that window wins, this one closes.
			const other = Object.values(state.windows).find(
				(w) => w.key === action.key && w.id !== action.id,
			);
			if (other) {
				if (win.desk === state.desk)
					return raise(close(state, action.id), other.id);
				// A window out of sight handed over: the view stays where the owner is.
				return close(state, action.id);
			}
			return update(state, action.id, { href: action.href, key: action.key });
		}
		case "setTitle": {
			const win = state.windows[action.id];
			if (!win || win.title === action.title) return state;
			return update(state, action.id, { title: action.title });
		}
		case "setBadge": {
			const win = state.windows[action.id];
			if (!win || win.badge === action.badge) return state;
			return update(state, action.id, { badge: action.badge });
		}
		case "setChromeless": {
			const win = state.windows[action.id];
			if (!win || win.chromeless === action.chromeless) return state;
			return update(state, action.id, { chromeless: action.chromeless });
		}
		case "setSidebar": {
			const win = state.windows[action.id];
			if (!win || win.sidebar === action.open) return state;
			return update(state, action.id, { sidebar: action.open });
		}
		case "cycle":
			return cycle(state, action.dir);
		case "viewport":
			return viewport(state, action.area);
		case "bringAllToFront": {
			// Shown windows keep their relative order and move above the minimized ones.
			const shown = state.order.filter((id) => isShown(state.windows[id]));
			const rest = state.order.filter((id) => !isShown(state.windows[id]));
			const order = [...rest, ...shown];
			return order.every((id, i) => id === state.order[i])
				? state
				: { ...state, order };
		}
		case "gotoDesk":
			return show(state, action.desk);
		case "addDesk":
			return addDesk(state, action.go);
		case "removeDesk":
			return removeDesk(state, action.desk);
		case "moveToDesk":
			return moveToDesk(state, action.ids, action.desk);
		case "carry":
			return carry(state, action.id, action.desk);
		case "replace":
			return action.state;
	}
}

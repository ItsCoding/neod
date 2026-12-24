/**
 * Which sessions are tabs of which Terminal window (spec 14, 3.1), per browser. The rule everywhere: **a session is in at
 * most one window's list**, so two sockets of one device never fight for it. These lists are views: nothing here talks to
 * the server, so nothing here can end, detach or remove a session.
 */
import { SessionId } from "@neo/shared";
import { MAX_WINDOWS } from "@/features/desktop/limits";
import type { DesktopState, Win, WinId } from "@/features/desktop/types";
import { instanceOf, sessionIdOf, terminalHref } from "./href";

export const WINDOWS_KEY = "neo-terminal-windows:v1";
/** The one flat list from before there were several windows: read once, never written. */
export const OLD_TABS_KEY = "neo-terminal-tabs";
export const MAX_TABS = 16;
/** The window whose addresses have no `instance`; the phone and the classic view have only this one. */
export const MAIN_WINDOW = "main";

/** Tab ids by window name (`main` or an instance), each in the order of the strip. */
export type TerminalWindows = Readonly<Record<string, readonly string[]>>;

const isSession = (id: unknown): id is string =>
	SessionId.safeParse(id).success;
const isWindow = (name: string) =>
	name === MAIN_WINDOW || instanceOf(name) !== undefined;

const json = (raw: string): unknown => {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
};
const record = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

/** The session ids of a stored list, each once. */
const ids = (value: unknown): string[] =>
	Array.isArray(value) ? [...new Set(value.filter(isSession))] : [];

/** The stored lists; `oldRaw` seeds the main window when there is no new key yet. Anything unreadable gives nothing. */
export function parseTerminalWindows(
	raw: string | null,
	oldRaw: string | null,
): TerminalWindows {
	// A list is never cut on the way in: the one from before had no cap and kept the ids of killed sessions, so a running tab
	// can be anywhere in it. `useOpenTabs` drops the dead ids once the session list is known; `addTab` caps what is left.
	if (raw === null) {
		const old = ids(json(oldRaw ?? "[]"));
		return old.length > 0 ? { [MAIN_WINDOW]: old } : {};
	}
	const stored = record(json(raw));
	const windows = stored?.v === 1 ? record(stored.windows) : undefined;
	if (!windows) return {};
	// `main` first: it wins a session that is in two lists.
	const names = Object.keys(windows)
		.filter(isWindow)
		.sort((a, b) => Number(b === MAIN_WINDOW) - Number(a === MAIN_WINDOW))
		// A bound against garbage only: `pruneWindows` keeps the lists to the window limit, and it knows which are open.
		.slice(0, 2 * MAX_WINDOWS);
	const seen = new Set<string>();
	const result: Record<string, readonly string[]> = {};
	for (const name of names) {
		const tabs = ids(record(windows[name])?.tabs).filter((id) => !seen.has(id));
		for (const id of tabs) seen.add(id);
		result[name] = tabs;
	}
	return result;
}

export function ownerOf(
	lists: TerminalWindows,
	id: string,
): string | undefined {
	return Object.keys(lists).find((name) => lists[name]?.includes(id));
}

/** The lists with `name` set to `tabs`; an empty window is forgotten (the main one stays). */
function withList(
	lists: TerminalWindows,
	name: string,
	tabs: readonly string[],
): TerminalWindows {
	const { [name]: _, ...rest } = lists;
	return tabs.length === 0 && name !== MAIN_WINDOW
		? rest
		: { ...lists, [name]: tabs };
}

export function removeTab(
	lists: TerminalWindows,
	name: string,
	id: string,
): TerminalWindows {
	const tabs = lists[name];
	if (!tabs?.includes(id)) return lists;
	return withList(
		lists,
		name,
		tabs.filter((other) => other !== id),
	);
}

/** `tabs` with `id` before `beforeId`, or at the end. */
const inserted = (
	tabs: readonly string[],
	id: string,
	beforeId: string | null,
): string[] => {
	const rest = tabs.filter((other) => other !== id);
	const at = beforeId === null ? -1 : rest.indexOf(beforeId);
	rest.splice(at < 0 ? rest.length : at, 0, id);
	return rest;
};

/**
 * The session as a tab of `name` and of no other window. A full window lets tabs go, those of `ended` sessions before
 * those of running ones, the oldest first (a running session keeps running).
 */
export function addTab(
	lists: TerminalWindows,
	name: string,
	id: string,
	ended: ReadonlySet<string> = new Set(),
): TerminalWindows {
	if (!isSession(id)) return lists;
	const owner = ownerOf(lists, id);
	if (owner === name) return lists;
	const without = owner === undefined ? lists : removeTab(lists, owner, id);
	const tabs = [...(without[name] ?? []), id];
	const over = Math.max(0, tabs.length - MAX_TABS);
	const gone = new Set(
		tabs.filter((tab) => tab !== id && ended.has(tab)).slice(0, over),
	);
	return withList(
		without,
		name,
		tabs.filter((tab) => !gone.has(tab)).slice(-MAX_TABS),
	);
}

/** Moves a tab to another window, before `beforeId` or at its end. A full window takes nothing: the lists stay as they are. */
export function moveTab(
	lists: TerminalWindows,
	id: string,
	to: string,
	beforeId: string | null = null,
): TerminalWindows {
	const owner = ownerOf(lists, id);
	const target = lists[to] ?? [];
	if (!isSession(id) || (owner !== to && target.length >= MAX_TABS))
		return lists;
	const without =
		owner === undefined || owner === to ? lists : removeTab(lists, owner, id);
	return withList(without, to, inserted(target, id, beforeId));
}

/** A new order within one window: `id` before `beforeId`, or at the end. */
export function reorderTab(
	lists: TerminalWindows,
	name: string,
	id: string,
	beforeId: string | null,
): TerminalWindows {
	const tabs = lists[name];
	if (!tabs?.includes(id) || id === beforeId) return lists;
	const next = inserted(tabs, id, beforeId);
	return next.every((other, i) => other === tabs[i])
		? lists
		: withList(lists, name, next);
}

/**
 * Which window shows a session that is to be opened in `fallback`: the open window (`live`) that holds it already, else
 * `fallback`, which takes it.
 */
export function openTab(
	lists: TerminalWindows,
	id: string,
	fallback: string,
	live: readonly string[],
): { lists: TerminalWindows; window: string } {
	const owner = ownerOf(lists, id);
	if (owner !== undefined && live.includes(owner))
		return { lists, window: owner };
	return { lists: addTab(lists, fallback, id), window: fallback };
}

/**
 * The list of a window that is not open here stays: another browser tab of neod shares these lists and may show it. Only
 * beyond `limit` lists the oldest of those go; never the main one, never one of an open window (`keep`).
 */
export function pruneWindows(
	lists: TerminalWindows,
	keep: readonly string[],
	limit = MAX_WINDOWS,
): TerminalWindows {
	const names = Object.keys(lists);
	const spare = names
		.filter((name) => name !== MAIN_WINDOW && !keep.includes(name))
		.sort();
	const gone = new Set(spare.slice(0, Math.max(0, names.length - limit)));
	if (gone.size === 0) return lists;
	return Object.fromEntries(
		names
			.filter((name) => !gone.has(name))
			.map((name) => [name, lists[name] ?? []]),
	);
}

/** Takes away the tabs of sessions that are not in `known` (they no longer exist). */
export function dropUnknown(
	lists: TerminalWindows,
	name: string,
	known: ReadonlySet<string>,
): TerminalWindows {
	const tabs = lists[name];
	if (!tabs || tabs.every((id) => known.has(id))) return lists;
	return withList(
		lists,
		name,
		tabs.filter((id) => known.has(id)),
	);
}

let cache:
	| { raw: string | null; oldRaw: string | null; lists: TerminalWindows }
	| undefined;
const listeners = new Set<() => void>();

/** The lists of this browser: the same object until the stored text changes. */
export function readTerminalWindows(): TerminalWindows {
	const raw = localStorage.getItem(WINDOWS_KEY);
	const oldRaw = raw === null ? localStorage.getItem(OLD_TABS_KEY) : null;
	if (cache?.raw !== raw || cache.oldRaw !== oldRaw) {
		cache = { raw, oldRaw, lists: parseTerminalWindows(raw, oldRaw) };
	}
	return cache.lists;
}

/** Applies a change and stores it in one write, so a move between two windows is never half done. */
export function updateTerminalWindows(
	change: (lists: TerminalWindows) => TerminalWindows,
): TerminalWindows {
	const current = readTerminalWindows();
	const next = change(current);
	if (next === current) return current;
	localStorage.setItem(
		WINDOWS_KEY,
		JSON.stringify({
			v: 1,
			windows: Object.fromEntries(
				Object.entries(next).map(([name, tabs]) => [name, { tabs }]),
			),
		}),
	);
	for (const listener of [...listeners]) listener();
	return readTerminalWindows();
}

export function subscribeTerminalWindows(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Applies `pruneWindows` to the stored lists, with the windows that are open here. No session is touched. */
export function pruneTerminalWindows(live: readonly string[]): void {
	updateTerminalWindows((lists) => pruneWindows(lists, live));
}

/** The window key of the Terminal window `name`, as the page table makes it. */
export const windowKeyOf = (name: string) =>
	name === MAIN_WINDOW ? "terminal" : `terminal:${name}`;

/** The name a Terminal window has in the lists, from its window key. */
export const windowNameOf = (key: string) =>
	key.slice("terminal:".length) || MAIN_WINDOW;

/**
 * The open Terminal windows of the desktop, in the order their numbers ("Window 2") come from: the main window, then by the
 * age of their tokens (`newInstance`). Window ids would not do: after a reload they follow the stacking order.
 */
export function terminalWindows(
	windows: Readonly<Record<WinId, Win>>,
): { name: string; id: WinId }[] {
	const rank = (name: string) => (name === MAIN_WINDOW ? "" : name);
	return Object.values(windows)
		.filter((win) => win.app === "terminal")
		.map((win) => ({ name: windowNameOf(win.key), id: win.id }))
		.sort((a, b) => (rank(a.name) < rank(b.name) ? -1 : 1));
}

/**
 * Where a link into the Terminal goes on the desktop (spec 14, 3.1): to the window that holds its session, else to the
 * open window it names, else to the last focused Terminal window, else to the main one. Returns the address of that window.
 */
export function resolveTerminalHref(href: string, state: DesktopState): string {
	// Bottom to top: the last one is the one focused last. A window of the shown desktop comes before one elsewhere.
	const rank = (id: WinId) => (state.windows[id]?.desk === state.desk ? 1 : 0);
	const open = [...state.order]
		.sort((a, b) => rank(a) - rank(b))
		.flatMap((id) => {
			const win = state.windows[id];
			return win ? terminalWindows({ [id]: win }).map((w) => w.name) : [];
		});
	const session = sessionIdOf(href);
	const owner = session ? ownerOf(readTerminalWindows(), session) : undefined;
	const named = instanceOf(
		new URLSearchParams(href.split("?", 2)[1]).get("instance"),
	);
	const name =
		[owner, named].find((w) => w !== undefined && open.includes(w)) ??
		open.at(-1) ??
		MAIN_WINDOW;
	return terminalHref(href, {
		instance: name === MAIN_WINDOW ? undefined : name,
	});
}

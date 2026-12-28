import type { MemoryMapFilter } from "@neo/shared";
import { useSyncExternalStore } from "react";
import { sinceFor, type TimeFilter } from "../model";
import type { Found } from "./model";

// The map as it stands, kept while the app's pages change (a fact and back). Ids and choices only, never a name or a text.
// One choice outlives the tab: whether the graph beside a search is hidden.

export type KindFilter = "page" | "topic" | "fact" | "conversation";
/** What the map shows: projects and their topics, or everything. */
export type MapTab = "topics" | "all";

export const EVERY_KIND: Readonly<Record<KindFilter, boolean>> = {
	page: true,
	topic: true,
	fact: true,
	conversation: true,
};

export interface MapViewState {
	/** Null: topics once there are any, else everything. */
	shows: MapTab | null;
	kinds: Readonly<Record<KindFilter, boolean>>;
	project: string;
	days: TimeFilter;
	/** The time the time filter counts back from: when it was chosen. */
	now: number;
	old: boolean;
	/** The open bubbles. */
	open: string[];
	selected: string | null;
	/** Whether the chosen dot has its card (not when it was chosen in a list). */
	card: boolean;
	/** Null: what this device starts with. */
	view: "graph" | "list" | null;
	/** Projects of the list that were folded or unfolded by hand. */
	shut: Readonly<Record<string, boolean>>;
	/** How many rows of a group of the list are shown. */
	more: Readonly<Record<string, number>>;
	/** The phone's search: which of its two tabs. */
	tab: "results" | "graph";
	/** "Show in map" asked for this item: its bubble is still to open. */
	reveal: Found | null;
	graphHidden: boolean;
}

const HIDDEN = "neo.memory.graph-hidden";

function storedHidden(): boolean {
	try {
		return localStorage.getItem(HIDDEN) === "1";
	} catch {
		return false;
	}
}

const start = (): MapViewState => ({
	shows: null,
	kinds: EVERY_KIND,
	project: "",
	days: "",
	now: 0,
	old: true,
	open: [],
	selected: null,
	card: false,
	view: null,
	shut: {},
	more: {},
	tab: "results",
	reveal: null,
	graphHidden: storedHidden(),
});

let state: MapViewState | null = null;
const listeners = new Set<() => void>();
const current = () => {
	state ??= start();
	return state;
};

export function setMapView(patch: Partial<MapViewState>): void {
	state = { ...current(), ...patch };
	for (const listener of listeners) listener();
}

export function setGraphHidden(hidden: boolean): void {
	try {
		if (hidden) localStorage.setItem(HIDDEN, "1");
		else localStorage.removeItem(HIDDEN);
	} catch {
		// without storage it is remembered until the tab is closed
	}
	setMapView({ graphHidden: hidden });
}

/** Back to the start, as after a reload of the page. */
export function resetMapView(): void {
	state = null;
	for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export const useMapView = () => useSyncExternalStore(subscribe, current);

export function filterOf(
	view: MapViewState,
	shows: MapTab = "all",
): MemoryMapFilter {
	const since = sinceFor(view.days, view.now);
	const topics = shows === "topics";
	return {
		...(topics ? { topics } : {}),
		kinds: topics
			? ["topic"]
			: (Object.keys(view.kinds) as KindFilter[]).filter(
					(kind) => view.kinds[kind],
				),
		...(view.project ? { project: view.project } : {}),
		...(since === undefined ? {} : { since }),
		old: !topics && view.old,
		...(view.open.length ? { open: view.open } : {}),
	};
}

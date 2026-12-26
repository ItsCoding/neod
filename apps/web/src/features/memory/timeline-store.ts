import type { MemoryTimelineKind } from "@neo/shared";
import { useSyncExternalStore } from "react";

// The timeline as it stands, kept while the app's pages change (a conversation and back). Memory of the page only.

export type TimelineState = {
	view: "day" | "week";
	/** The first day of the week shown; "": the current one. */
	week: string;
	project: string;
	device: string;
	kind: MemoryTimelineKind | "";
	/** Days whose folded entries are shown. */
	open: Readonly<Record<string, boolean>>;
	/** Where the conversation that is open was opened from. */
	origin: "search" | "timeline";
};

const START: TimelineState = {
	view: "day",
	week: "",
	project: "",
	device: "",
	kind: "",
	open: {},
	origin: "search",
};

let state = START;
const listeners = new Set<() => void>();

export function setTimeline(patch: Partial<TimelineState>): void {
	state = { ...state, ...patch };
	for (const listener of listeners) listener();
}

export const resetTimeline = () => setTimeline(START);

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export const useTimelineState = () =>
	useSyncExternalStore(subscribe, () => state);

import { useCallback, useSyncExternalStore } from "react";

/** The desktop widgets the Activity app offers. Which ones are on is the browser's own choice (per device, like the window layout). */
export const WIDGET_IDS = ["cpu", "memory", "network"] as const;
export type WidgetId = (typeof WIDGET_IDS)[number];
export type WidgetState = Record<WidgetId, boolean>;

export const WIDGETS_KEY = "neo-desktop-widgets:v1";
const OFF: WidgetState = { cpu: false, memory: false, network: false };

/** The stored choice; anything unreadable or of another shape is "all off". */
export function loadWidgets(storage: Pick<Storage, "getItem">): WidgetState {
	try {
		const raw: unknown = JSON.parse(storage.getItem(WIDGETS_KEY) ?? "null");
		if (typeof raw !== "object" || raw === null || Array.isArray(raw))
			return OFF;
		const stored = raw as Record<string, unknown>;
		return {
			cpu: stored.cpu === true,
			memory: stored.memory === true,
			network: stored.network === true,
		};
	} catch {
		return OFF;
	}
}

export function saveWidgets(
	storage: Pick<Storage, "setItem">,
	state: WidgetState,
): void {
	try {
		storage.setItem(WIDGETS_KEY, JSON.stringify(state));
	} catch {
		// Storage blocked or full: the choice lasts until the page is closed.
	}
}

const listeners = new Set<() => void>();
let cache: { raw: string | null; state: WidgetState } | null = null;

function snapshot(): WidgetState {
	let raw: string | null = null;
	try {
		raw = localStorage.getItem(WIDGETS_KEY);
	} catch {
		raw = null;
	}
	if (cache?.raw !== raw) cache = { raw, state: loadWidgets(localStorage) };
	return cache.state;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	const onStorage = (e: StorageEvent) => {
		if (e.key === WIDGETS_KEY) listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

/** Which widgets are on, and a setter. Every window of the page sees a change at once. */
export function useWidgets(): [
	WidgetState,
	(id: WidgetId, on: boolean) => void,
] {
	const state = useSyncExternalStore(subscribe, snapshot, () => OFF);
	const set = useCallback((id: WidgetId, on: boolean) => {
		saveWidgets(localStorage, { ...snapshot(), [id]: on });
		for (const listener of [...listeners]) listener();
	}, []);
	return [state, set];
}

import { AppRef } from "@neo/shared";
import { useCallback, useSyncExternalStore } from "react";

/** The apps this device used last, newest first (native UI spec 7.8). Per device: they change on every app switch. */
export const RECENTS_KEY = "neo-recent-apps:v1";
export const RECENTS_MAX = 12;

/** `ref` at the front, once, at most 12. Does not change `list`. */
export function pushRecent(list: readonly AppRef[], ref: AppRef): AppRef[] {
	return [ref, ...list.filter((other) => other !== ref)].slice(0, RECENTS_MAX);
}

const NONE: AppRef[] = [];

/** What storage holds, as valid refs only; anything that is not a list is no list. */
function parse(raw: string): AppRef[] {
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return NONE;
	}
	if (!Array.isArray(json)) return NONE;
	const refs: AppRef[] = [];
	for (const item of json) {
		const ref = AppRef.safeParse(item);
		if (ref.success && !refs.includes(ref.data)) refs.push(ref.data);
	}
	return refs.slice(0, RECENTS_MAX);
}

// The list is read from storage on every snapshot and cached by the raw string, so a write from another tab shows after its
// `storage` event. When storage cannot be read or written, the page keeps its own list for as long as it lives.
let cachedRaw: string | null = null;
let cachedList: AppRef[] = NONE;
/** The page's own list, used while storage cannot be read, or cannot take the write that `heldAt` saw. */
let memory: AppRef[] = NONE;
/** What storage held when a write failed (`undefined`: it could not even be read); `null` while writes work. */
let heldAt: string | null | undefined = null;
const listeners = new Set<() => void>();

function snapshot(): AppRef[] {
	let raw: string | null;
	try {
		raw = localStorage.getItem(RECENTS_KEY);
	} catch {
		return memory;
	}
	// Storage takes no writes: the page's list stands until storage changes under it (another tab).
	if (heldAt !== null) {
		if (heldAt === raw) return memory;
		heldAt = null;
	}
	if (raw === cachedRaw) return cachedList;
	cachedRaw = raw;
	cachedList = raw === null ? NONE : parse(raw);
	return cachedList;
}

function touch(ref: AppRef) {
	const next = pushRecent(snapshot(), ref);
	try {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
		heldAt = null;
		memory = NONE;
	} catch {
		memory = next;
		try {
			heldAt = localStorage.getItem(RECENTS_KEY);
		} catch {
			heldAt = undefined;
		}
	}
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key === RECENTS_KEY || event.key === null) listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

export function useRecentApps(): {
	recents: AppRef[];
	touch(ref: AppRef): void;
} {
	const recents = useSyncExternalStore(subscribe, snapshot, () => NONE);
	return { recents, touch: useCallback(touch, []) };
}

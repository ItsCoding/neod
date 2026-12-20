import { isSafeNextPath } from "@neo/shared";
import { useSyncExternalStore } from "react";

// Where a service window should open its app: "Open in VS Code" asks for `/?folder=<the session's directory>`. The window
// model (and the layout saved from it) knows a route and nothing more, so the path travels beside it, in memory: a window
// restored by a reload opens the app's start page, which is what the app itself remembers.

const paths = new Map<string, string>();
const listeners = new Set<() => void>();

/** Asks the window of a route (open now or opened next) to load `path`. A path that is not a safe next-path is dropped. */
export function setServicePath(routeId: string, path: string): void {
	if (!isSafeNextPath(path)) return;
	if (paths.get(routeId) === path) return;
	paths.set(routeId, path);
	for (const listener of listeners) listener();
}

export function servicePathOf(routeId: string): string | undefined {
	return paths.get(routeId);
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

/** The path asked for a route, or undefined; the component re-renders when it changes. */
export function useServicePath(routeId: string | null): string | undefined {
	return useSyncExternalStore(
		subscribe,
		() => (routeId === null ? undefined : paths.get(routeId)),
		() => undefined,
	);
}

/** Forgets every path (tests). */
export function clearServicePaths(): void {
	paths.clear();
}

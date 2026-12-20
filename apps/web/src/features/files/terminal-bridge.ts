import { useSyncExternalStore } from "react";

/**
 * How the remote view of Files reaches the terminal session it was opened from (native UI 9.5). The Terminal and Files are
 * separate windows (separate apps on the phone) of one page: a Terminal that this device controls registers what "go to this
 * folder" does for its session (types `cd` into it), and Files offers "Open this folder in the terminal" only while a session
 * has one. A device that only watches registers nothing.
 */

type Cd = (path: string) => void;

const handlers = new Map<string, Cd>();
const listeners = new Set<() => void>();

const emit = () => {
	for (const listener of listeners) listener();
};

/** The Terminal of `sessionId` can be told to change folder, until the returned function is called. */
export function registerTerminalCd(sessionId: string, cd: Cd): () => void {
	handlers.set(sessionId, cd);
	emit();
	return () => {
		if (handlers.get(sessionId) === cd) handlers.delete(sessionId);
		emit();
	};
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

/** What changes the folder of this session's terminal, or undefined when this device does not control it. */
export function useTerminalCd(sessionId: string | undefined): Cd | undefined {
	return useSyncExternalStore(subscribe, () =>
		sessionId === undefined ? undefined : handlers.get(sessionId),
	);
}

/** The same, for code that is not a component (the Terminal's own tests; a click handler that reads it once). */
export const terminalCdOf = (sessionId: string): Cd | undefined =>
	handlers.get(sessionId);

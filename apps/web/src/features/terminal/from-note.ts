// A line a note asked to have put at a prompt, on its way to the terminal. It is kept in this window's memory only, for a
// short while, and taken once. It is typed, never sent off: nothing here or in the Terminal presses Enter.
import { terminalLines } from "@neo/shared";

export type FromNote = {
	line: string;
	/** The title of the page, and its id for the way back (null: unknown). */
	page: string;
	noteId: string | null;
};

/** A line older than this is no longer what the owner is waiting for. */
export const FROM_NOTE_MS = 60_000;

const waiting = new Map<string, FromNote & { at: number }>();
const listeners = new Set<() => void>();

/** Exactly one line that types as it is: no break, no control character, nothing that is not seen. */
export function isTypable(line: string): boolean {
	const read = terminalLines(line);
	return "lines" in read && read.lines.length === 1 && read.lines[0] === line;
}

export function putForTerminal(sessionId: string, from: FromNote): void {
	if (!isTypable(from.line)) return;
	waiting.set(sessionId, { ...from, at: Date.now() });
	for (const listener of listeners) listener();
}

export function subscribeFromNote(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** What waits for this session, without taking it. */
export function waitingFor(sessionId: string): FromNote | null {
	const found = waiting.get(sessionId);
	if (!found) return null;
	if (Date.now() - found.at <= FROM_NOTE_MS) return found;
	waiting.delete(sessionId);
	return null;
}

export function takeFromNote(sessionId: string): FromNote | null {
	const found = waitingFor(sessionId);
	waiting.delete(sessionId);
	return found;
}

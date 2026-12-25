// A line a note asked to have at a prompt, on its way to the terminal. It is kept in this window's memory only. neod types
// it on the owner's click and never by itself: nothing here or in the Terminal presses Enter.
import { terminalLines } from "@neo/shared";

export type FromNote = {
	line: string;
	/** The title of the page, and its id for the way back (null: unknown). */
	page: string;
	noteId: string | null;
};

/** A line older than this is no longer put: the page may say something else by now. */
export const FROM_NOTE_MS = 10 * 60_000;

/** `put`: typed once. `late`: it waited too long. */
export type FromNoteOutcome = "put" | "late";
type Waiting = FromNote & {
	at: number;
	claimed?: boolean;
	/** What became of it, kept for its session however often the screen changes. */
	outcome?: FromNoteOutcome;
};
const waiting = new Map<string, Waiting>();
const listeners = new Set<() => void>();
const tell = () => {
	for (const listener of listeners) listener();
};

/** Exactly one line that types as it is: no break, no control character, nothing that is not seen. */
export function isTypable(line: string): boolean {
	const read = terminalLines(line);
	return "lines" in read && read.lines.length === 1 && read.lines[0] === line;
}

/** False when it is not a line that can be typed; the caller says so. */
export function putForTerminal(sessionId: string, from: FromNote): boolean {
	if (!isTypable(from.line)) return false;
	waiting.set(sessionId, { ...from, at: Date.now() });
	tell();
	return true;
}

export function subscribeFromNote(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** What waits for this session, without taking it. */
export const waitingFor = (sessionId: string): Waiting | null =>
	waiting.get(sessionId) ?? null;

export function takeFromNote(sessionId: string): Waiting | null {
	const found = waitingFor(sessionId);
	if (waiting.delete(sessionId)) tell();
	return found;
}

export function setFromNoteOutcome(
	sessionId: string,
	outcome: FromNoteOutcome,
): void {
	const found = waiting.get(sessionId);
	if (!found) return;
	waiting.set(sessionId, { ...found, outcome });
	tell();
}

/** A terminal of this window shows what waits for it. */
export function claimFromNote(sessionId: string): void {
	const found = waiting.get(sessionId);
	if (found) found.claimed = true;
}

/**
 * Takes away what no terminal of this window asked for (it opened in another window, or not at all). True when there was
 * such a line.
 */
export function dropUnclaimed(sessionId: string): boolean {
	const found = waiting.get(sessionId);
	if (!found || found.claimed) return false;
	waiting.delete(sessionId);
	return true;
}

// The running notes on this computer: the rows waiting to be written of (in memory only), and what was written, which waits
// for neod and stays while its session may still need it, one entry of the store for each session.

import type {
	MemoryNoteInput,
	MemoryRow,
	MemorySummaryInput,
} from "./memory.js";
import { type Api, updateStored } from "./state.js";

type Timer = { cancel: () => void };

/** What one Claude Code process knows of its running notes. */
export interface Noting {
	/** neod's last hello said that this computer writes notes. */
	on: boolean;
	/** Since when, by this computer's clock: nothing written before is noted or summarised. */
	since: number;
	/** Rows that went to neod and have no note yet, by session and subagent (`bufferKey`). */
	rows: Map<string, MemoryRow[]>;
	/** Those to write of: the conversation after a turn that ended with an answer, a subagent after its run. */
	due: Set<string>;
	/** Subagents whose run has been written of. */
	done: Set<string>;
	/** The times of turns that did not end with an answer: nothing of them is written of. */
	skipped: [number, number][];
	turnAt?: number;
	/** When the turn before ended. */
	endAt?: number;
	calling: boolean;
	/** The model is not to be had in this session: no more calls. */
	stopped: boolean;
	pausedUntil: number;
	failures: number;
	/** The facts told at the start, told again after a compaction of the session that got them. */
	facts?: { session: string; localId: string; text: string };
	retry?: Timer;
	pause?: Timer;
	/** Whether the summary of an earlier session is still to be looked for. */
	atStart: boolean;
	/** Runs after each sending. */
	sent?: () => void;
}

export const newNoting = (): Noting => ({
	on: false,
	since: 0,
	rows: new Map(),
	due: new Set(),
	done: new Set(),
	skipped: [],
	calling: false,
	stopped: false,
	pausedUntil: 0,
	failures: 0,
	atStart: false,
});

/** `lane`: a subagent's id, "" for the conversation itself. */
export const bufferKey = (session: string, lane: string) =>
	`${session} ${lane}`;

/** The most rows of one buffer: older ones are passed over. */
const ROWS_KEPT = 200;

const isSkipped = (noting: Noting, row: MemoryRow) =>
	!row.lane &&
	noting.skipped.some(([from, to]) => row.at > from && row.at <= to);

/** Takes rows that neod has now: what a note may be written of. Those from before `since` are not. */
export function collect(
	noting: Noting,
	session: string,
	lane: string,
	rows: readonly MemoryRow[],
	since: number,
): void {
	const key = bufferKey(session, lane);
	if (lane !== "" && noting.done.has(lane)) return;
	const have = noting.rows.get(key) ?? [];
	for (const row of rows)
		if (row.at >= since && !isSkipped(noting, row)) have.push(row);
	if (have.length > 0) noting.rows.set(key, have.slice(-ROWS_KEPT));
}

/** A turn that ended otherwise than with an answer: what was said in it is not written of. */
export function skip(
	noting: Noting,
	session: string,
	from: number,
	to: number,
) {
	noting.skipped = [...noting.skipped.slice(-19), [from, to]];
	const key = bufferKey(session, "");
	const rows = noting.rows.get(key);
	if (!rows) return;
	noting.rows.set(
		key,
		rows.filter((row) => !isSkipped(noting, row)),
	);
}

/** Notes were switched on at `since`: nothing from before is written of, also not what waits in memory. */
export function switchedOn(noting: Noting, since: number): void {
	noting.since = since;
	for (const [key, rows] of noting.rows) {
		const after = rows.filter((row) => row.at >= since);
		if (after.length > 0) noting.rows.set(key, after);
		else {
			noting.rows.delete(key);
			noting.due.delete(key);
		}
	}
}

/** Written before notes were last switched on: of an older conversation, or of an older part of one. */
export const older = (noting: Noting, entry: StoredNotes): boolean =>
	entry.at < noting.since;

/** Nothing of what is held in memory is written of any more. */
export function forgetRows(noting: Noting): void {
	noting.rows.clear();
	noting.due.clear();
}

// --------------------------------------------------------------------------------------------------------------- the store

export interface StoredNotes {
	localId: string;
	session: string;
	/** neod's Yes they were written under. */
	yesAt?: number;
	/** When the newest note was written. */
	at: number;
	notes: (MemoryNoteInput & { sent?: true })[];
	/** `covers`: how many notes there were when it was written. */
	summary?: MemorySummaryInput & { sent?: true; covers: number };
	/** What the person asked, as it went to neod: for the summary. */
	asks?: string[];
	ended?: true;
	/** The owner deleted this conversation in neod: nothing more of it. */
	gone?: true;
}

const NOTES = "n:";
export const noteKey = (localId: string, session: string) =>
	`${NOTES}${localId}:${session}`;

export async function noteKeys($: Api): Promise<string[]> {
	return (await $.store.keys()).filter((key) => key.startsWith(NOTES));
}

export async function readNotes(
	$: Api,
	key: string,
): Promise<StoredNotes | undefined> {
	const value = (await $.store.get(key)) as Partial<StoredNotes> | undefined;
	return Array.isArray(value?.notes) &&
		typeof value.localId === "string" &&
		typeof value.session === "string"
		? (value as StoredNotes)
		: undefined;
}

/** Reads, changes and writes the entry of one session, made where there is none. */
export async function changeNotes(
	$: Api,
	localId: string,
	session: string,
	change: (entry: StoredNotes) => void,
): Promise<void> {
	await updateStored($, noteKey(localId, session), (value) => {
		const entry = value as unknown as StoredNotes;
		entry.localId = localId;
		entry.session = session;
		entry.at ??= 0;
		entry.notes ??= [];
		change(entry);
	});
}

export async function dropAllNotes($: Api): Promise<void> {
	for (const key of await noteKeys($)) await $.store.delete(key);
}

/** Whether neod has not had something of it. */
export const unsentNotes = (entry: StoredNotes): boolean =>
	!entry.gone &&
	(entry.notes.some((note) => !note.sent) ||
		(!!entry.summary && !entry.summary.sent));

/** Whether there are notes that its summary does not know of. */
export const uncovered = (entry: StoredNotes): boolean =>
	!entry.gone && entry.notes.length > (entry.summary?.covers ?? 0);

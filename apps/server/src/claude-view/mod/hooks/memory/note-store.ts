// The running notes on this computer: the rows waiting to be written of (in memory only), and what was written, which waits
// for neod and stays while its session may still need it, one entry of the store for each project and session. Nothing
// here ever puts two projects together: a session that went on in another folder has rows, notes and a summary for each.

import type {
	MemoryNoteInput,
	MemoryRow,
	MemorySummaryInput,
} from "./memory.js";
import { type Api, updateStored, type Went } from "./state.js";

type Timer = { cancel: () => void };

/** What one Claude Code process knows of its running notes. */
export interface Noting {
	/** neod's last hello said that this computer writes notes. */
	on: boolean;
	/** Since when, by this computer's clock: nothing written before is noted or summarised. */
	since: number;
	/** Rows that neod has and no note yet, by project, session and subagent (`bufferKey`). */
	rows: Map<string, MemoryRow[]>;
	/** Those to write of (`laneKey`): the conversation after a turn that ended with an answer, a subagent after its run. */
	due: Set<string>;
	/** Buffers of subagents that have been written of. */
	done: Set<string>;
	/** Subagents a call was made for (`laneKey`), and those whose call failed once. */
	agents: Set<string>;
	failed: Set<string>;
	/** The session neod was last told of that it gets no more notes of helper agents. */
	full?: string;
	/** How far this process has read its own transcripts, by the project's cursor of each file. */
	read: Map<string, { at: number; went?: Went }>;
	/** The times of turns that did not end with an answer: nothing of them is written of. */
	skipped: [number, number][];
	/** A turn of the conversation goes on. */
	running: boolean;
	turnAt?: number;
	/** When the turn before ended. */
	endAt?: number;
	calling: boolean;
	/** The model is not to be had in this session: no more calls. */
	stopped: boolean;
	pausedUntil: number;
	failures: number;
	/**
	 * What neod said at the start are this computer's own facts: given again after a compaction of the session that was
	 * told them, while neod cannot be asked.
	 */
	facts?: { session: string; localId: string; own: string };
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
	agents: new Set(),
	failed: new Set(),
	read: new Map(),
	skipped: [],
	running: false,
	calling: false,
	stopped: false,
	pausedUntil: 0,
	failures: 0,
	atStart: false,
});

/** `lane`: a subagent's id, "" for the conversation itself. */
export const laneKey = (session: string, lane: string) => `${session} ${lane}`;

export const bufferKey = (localId: string, session: string, lane: string) =>
	`${localId} ${laneKey(session, lane)}`;

/** What `bufferKey` was made of; none of the three holds a space. */
export function partsOf(key: string) {
	const [localId = "", session = "", lane = ""] = key.split(" ");
	return { localId, session, lane };
}

/** The most rows of one buffer: older ones are passed over. */
const ROWS_KEPT = 200;

const isSkipped = (noting: Noting, row: MemoryRow) =>
	!row.lane &&
	noting.skipped.some(([from, to]) => row.at > from && row.at <= to);

/** Takes rows that neod has now: what a note of this project may be written of. Those from before `since` are not. */
export function collect(
	noting: Noting,
	localId: string,
	session: string,
	lane: string,
	rows: readonly MemoryRow[],
	since: number,
): void {
	const key = bufferKey(localId, session, lane);
	if (noting.done.has(key)) return;
	const have = noting.rows.get(key) ?? [];
	for (const row of rows)
		if (row.at >= since && !isSkipped(noting, row)) have.push(row);
	if (have.length > 0) noting.rows.set(key, have.slice(-ROWS_KEPT));
}

/** A turn that ended otherwise than with an answer: what was said in it is not written of, in no project. */
export function skip(
	noting: Noting,
	session: string,
	from: number,
	to: number,
) {
	noting.skipped = [...noting.skipped.slice(-19), [from, to]];
	for (const [key, rows] of noting.rows) {
		const of = partsOf(key);
		if (of.session !== session || of.lane !== "") continue;
		noting.rows.set(
			key,
			rows.filter((row) => !isSkipped(noting, row)),
		);
	}
}

/** Notes were switched on at `since`: nothing from before is written of, also not what waits in memory. */
export function switchedOn(noting: Noting, since: number): void {
	noting.since = since;
	for (const [key, rows] of noting.rows) {
		const after = rows.filter((row) => row.at >= since);
		if (after.length > 0) noting.rows.set(key, after);
		else noting.rows.delete(key);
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
	/** How many notes there were when a summary was last asked for and none could be kept. */
	tried?: number;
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

/** Reads, changes and writes the entry of one session in one project, made where there is none. */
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

/** The ids neod knows what an entry holds by. */
export const idsOf = (entry: StoredNotes): string[] => [
	...(entry.summary ? [entry.summary.id] : []),
	...entry.notes.map((note) => note.id),
];

/**
 * What the owner deleted in neod goes from this computer too. A summary that may hold a deleted note goes with it; a
 * deleted summary is not written anew from the same notes.
 */
export function withoutDeleted(
	entry: StoredNotes,
	gone: readonly string[],
): void {
	const left = entry.notes.filter((note) => !gone.includes(note.id));
	if (left.length < entry.notes.length) {
		entry.notes = left;
		delete entry.summary;
		delete entry.tried;
	}
	if (entry.summary && gone.includes(entry.summary.id)) {
		delete entry.summary;
		entry.tried = entry.notes.length;
	}
}

export async function dropAllNotes($: Api): Promise<void> {
	for (const key of await noteKeys($)) await $.store.delete(key);
}

/** Whether neod has not had something of it. */
export const unsentNotes = (entry: StoredNotes): boolean =>
	!entry.gone &&
	(entry.notes.some((note) => !note.sent) ||
		(!!entry.summary && !entry.summary.sent));

/** Whether there are notes that no summary was asked of yet. */
export const uncovered = (entry: StoredNotes): boolean =>
	!entry.gone &&
	entry.notes.length > Math.max(entry.summary?.covers ?? 0, entry.tried ?? 0);

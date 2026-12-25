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

/** A place in one transcript file: how far it was read, and what stood before that place (`tailOf`). */
export interface ReadTo {
	at: number;
	tail: string;
	went?: Went;
	localId: string;
	session: string;
}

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
	/** When neod was last asked for the summary of an entry, by the entry's key. */
	asked: Map<string, number>;
	/** How far this process has read its own transcripts, by the project's cursor of each file. */
	read: Map<string, ReadTo>;
	/** Where each buffered row was read from, by its uuid: what another process would have to read again. */
	from: Map<string, { key: string; at: number; went?: Went }>;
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
	asked: new Map(),
	read: new Map(),
	from: new Map(),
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

/** Forgets what was read of a session, so that it is read again from where the store says. */
function forgetRead(noting: Noting, session: string): void {
	for (const key of noting.rows.keys())
		if (partsOf(key).session === session) noting.rows.delete(key);
	for (const [key, to] of noting.read)
		if (to.session === session) noting.read.delete(key);
}

// ----------------------------------------------------------------------------------------------- the process that notes

/**
 * How long a process keeps the right to note a session after it last used it: then it is taken to be gone. While it writes
 * of the session the right is renewed (`holdNoter`).
 */
const NOTER_MS = 60_000;

/** The one that notes a session; `since`: from when the first one noted it. */
interface Noter {
	owner: string;
	until: number;
	since: number;
}

const noterKey = (session: string) => `noter:${session}`;

const heldByOther = (
	by: Partial<Noter> | undefined,
	owner: string,
	now: number,
) => {
	const left = Number(by?.until) - now;
	// one further ahead than a claim lasts is of a clock that was set back
	return by !== undefined && by.owner !== owner && left > 0 && left <= NOTER_MS;
};

/** Whether this process may note the session: nobody else holds the right. It is not taken by this. */
export async function mayNote(
	$: Api,
	session: string,
	owner: string,
): Promise<boolean> {
	const by = (await $.store.get(noterKey(session))) as
		| Partial<Noter>
		| undefined;
	return !heldByOther(by, owner, await $.clock.now());
}

/**
 * Takes or keeps the right to note a session: one process at a time, so that a session open twice is not noted twice.
 * Null while another holds it. `since`: from when the first one noted, `started` for the first.
 */
export async function claimNoter(
	$: Api,
	noting: Noting,
	session: string,
	owner: string,
	started: number,
): Promise<{ since: number } | null> {
	const key = noterKey(session);
	const held = await $.store.get(key, { isVersioned: true });
	const by = held.value as Partial<Noter> | undefined;
	const now = await $.clock.now();
	if (heldByOther(by, owner, now)) {
		forgetRead(noting, session);
		return null;
	}
	// taken over, or taken back: what is held in memory may be noted already
	if (by && by.owner !== owner) forgetRead(noting, session);
	const since = typeof by?.since === "number" ? by.since : started;
	const { isSet } = await $.store.set(
		key,
		{ owner, until: now + NOTER_MS, since } satisfies Noter,
		{ ifVersion: held.version },
	);
	return isSet ? { since } : null;
}

/**
 * Keeps the right to note a session while something of it is being written, however long the model takes. The returned
 * function ends that; a right given up or lost meanwhile stays so.
 */
export function holdNoter($: Api, session: string, owner: string): () => void {
	let over = false;
	let timer: { cancel: () => void } | undefined;
	const renew = () => {
		timer = $.clock.after(NOTER_MS / 3, () => {
			void (async () => {
				const now = await $.clock.now();
				if (over) return;
				await updateStored($, noterKey(session), (value) => {
					if (value.owner === owner && Number(value.until) > 0)
						value.until = now + NOTER_MS;
				});
				if (!over) renew();
			})().catch(() => {});
		});
	};
	renew();
	return () => {
		over = true;
		timer?.cancel();
	};
}

/** Gives the right up, and keeps from when the session was noted: the next one goes on from there. */
export async function releaseNoter(
	$: Api,
	session: string,
	owner: string,
): Promise<void> {
	const by = (await $.store.get(noterKey(session))) as
		| Partial<Noter>
		| undefined;
	if (by?.owner !== owner) return;
	await updateStored($, noterKey(session), (value) => {
		if (value.owner === owner) value.until = 0;
	});
}

// ------------------------------------------------------------------------------------------------------------- the marks

/** How many ids of noted rows are kept for one file; older ones are passed over by their time. */
const NOTED_KEPT = 100;

/**
 * How far one transcript file is dealt with, for whoever notes the session: everything before `at` is noted or passed
 * over, and of what comes after it the rows in `noted` are too. Kept in the store, so that no row is noted twice and none
 * is lost when another process takes over.
 */
export interface Mark {
	at: number;
	tail: string;
	went?: Went;
	/** Rows written before this are dealt with. */
	floor: number;
	/** Noted rows, by uuid and time. */
	noted: [string, number][];
}

const markKey = (localId: string, session: string) =>
	`noted:${localId}:${session}`;

export async function readMark(
	$: Api,
	localId: string,
	session: string,
	path: string,
): Promise<Mark | undefined> {
	const value = (await $.store.get(markKey(localId, session))) as
		| { files?: Record<string, Partial<Mark>> }
		| undefined;
	const mark = value?.files?.[path];
	return typeof mark?.at === "number" &&
		typeof mark.tail === "string" &&
		typeof mark.floor === "number" &&
		Array.isArray(mark.noted)
		? (mark as Mark)
		: undefined;
}

export async function writeMark(
	$: Api,
	localId: string,
	session: string,
	path: string,
	to: Pick<Mark, "at" | "tail" | "went">,
	noted: readonly MemoryRow[] = [],
): Promise<void> {
	await updateStored($, markKey(localId, session), (value) => {
		const files = (value.files ?? {}) as Record<string, Mark>;
		const had = files[path];
		const all: [string, number][] = [
			...(had?.noted ?? []),
			...noted.map((row): [string, number] => [row.uuid, row.at]),
		];
		const dropped = all.slice(0, -NOTED_KEPT);
		files[path] = {
			at: to.at,
			tail: to.tail,
			...(to.went ? { went: to.went } : {}),
			floor: Math.max(had?.floor ?? 0, ...dropped.map(([, at]) => at + 1)),
			noted: all.slice(-NOTED_KEPT),
		};
		value.files = files;
	});
}

// ------------------------------------------------------------------------------------------------------------ passed over

const skipKey = (session: string) => `skips:${session}`;

/**
 * What is kept per session goes once Claude Code has deleted the session's transcripts, as its cursors do. `there`: the
 * sessions with one. A mark goes only when none of its files is there, whatever a folder's listing says.
 */
export async function forgetSessions(
	$: Api,
	there: ReadonlySet<string>,
): Promise<void> {
	const keys = await $.store.keys();
	const marked = new Set<string>();
	for (const key of keys) {
		const session = /^noted:[^:]+:(.+)$/.exec(key)?.[1];
		if (session === undefined) continue;
		const value = (await $.store.get(key)) as { files?: object } | undefined;
		let held = there.has(session);
		for (const path of Object.keys(value?.files ?? {}))
			held ||= await $.fs.exists(path);
		if (held) marked.add(session);
		else await $.store.delete(key);
	}
	for (const key of keys) {
		const session = /^(?:noter|skips):(.+)$/.exec(key)?.[1];
		if (session !== undefined && !there.has(session) && !marked.has(session))
			await $.store.delete(key);
	}
}

/** A turn without an answer, for whichever process notes the session. */
export async function keepSkip(
	$: Api,
	session: string,
	from: number,
	to: number,
): Promise<void> {
	await updateStored($, skipKey(session), (value) => {
		value.ranges = [
			...((value.ranges ?? []) as unknown[]).slice(-19),
			[from, to],
		];
	});
}

/** Passes over what another process of this session said is not to be written of. */
export async function heardSkips(
	$: Api,
	noting: Noting,
	session: string,
): Promise<void> {
	const value = (await $.store.get(skipKey(session))) as
		| { ranges?: [number, number][] }
		| undefined;
	for (const [from, to] of value?.ranges ?? [])
		if (!noting.skipped.some(([a, b]) => a === from && b === to))
			skip(noting, session, from, to);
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

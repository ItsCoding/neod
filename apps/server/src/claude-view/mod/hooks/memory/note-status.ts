// What neod is told of the running notes on this computer: why they pause or stop and since when, and what each call of
// the model took. Numbers and fixed words only, never a word of a conversation. It waits in the store until neod has it.

import type { MemoryNoteWhy, NoteStatusRequest } from "./memory.js";
import { type Api, loadProjects, randomId, updateStored } from "./state.js";

const KEY = "note-status";
const CALLS_KEPT = 200;
const PAUSES_KEPT = 50;
const LEFT_KEPT = 50;

/**
 * Why a note, a part of a summary or a call's answer was not kept: fixed words only. It stays on this computer, to be read
 * when a note is missing.
 */
export type Left = {
	at: number;
	localId: string;
	what: "note" | "summary" | "call";
	part?: "asked" | "done" | "learned" | "next";
	why:
		| "empty"
		| "permission"
		| "reader"
		/** Nothing of the project may go. */
		| "gate"
		/** neod would not take it. */
		| "neod"
		/** The call had no answer. */
		| "failed"
		/** The answer was not the shape asked for. */
		| "shape";
};

type Call = {
	id: string;
	localId: string;
	at: number;
	input: number;
	output: number;
	plan: boolean;
};

type Pause = {
	id: string;
	localId?: string;
	why: MemoryNoteWhy;
	at: number;
	/** How long from its beginning, as planned or as it was. */
	lasts?: number;
};

interface Status {
	calls: Call[];
	pauses: Pause[];
	/** The pause or stop in force, one for the computer. */
	open?: Pause;
	/** What was not kept, never sent. */
	left?: Left[];
}

const statusOf = (value: unknown): Status => {
	const held = (value ?? {}) as Partial<Status>;
	return {
		calls: Array.isArray(held.calls) ? held.calls : [],
		pauses: Array.isArray(held.pauses) ? held.pauses : [],
		...(held.open ? { open: held.open } : {}),
		...(Array.isArray(held.left) ? { left: held.left } : {}),
	};
};

async function change($: Api, fn: (status: Status) => void): Promise<void> {
	await updateStored($, KEY, (value) => {
		const status = statusOf(value);
		fn(status);
		delete value.open;
		Object.assign(value, status, {
			calls: status.calls.slice(-CALLS_KEPT),
			pauses: status.pauses.slice(-PAUSES_KEPT),
			...(status.left ? { left: status.left.slice(-LEFT_KEPT) } : {}),
		});
	});
}

export async function noteLeft(
	$: Api,
	entries: readonly Omit<Left, "at">[],
): Promise<void> {
	if (entries.length === 0) return;
	const at = await $.clock.now();
	await change($, (status) => {
		status.left = [
			...(status.left ?? []),
			...entries.map((entry) => ({ at, ...entry })),
		];
	});
}

/** The newest word of a pause takes the place of the one that waits. */
const put = (status: Status, pause: Pause) => {
	status.pauses = [...status.pauses.filter((p) => p.id !== pause.id), pause];
};

/** Ends the pause in force at `now`; one that was planned to end earlier did so then. */
function end(status: Status, now: number): void {
	const { open } = status;
	if (!open) return;
	put(status, {
		...open,
		lasts: Math.min(now - open.at, open.lasts ?? Number.MAX_SAFE_INTEGER),
	});
	delete status.open;
}

export async function noteCall(
	$: Api,
	call: Omit<Call, "id" | "at">,
): Promise<void> {
	const at = await $.clock.now();
	await change($, (status) => {
		status.calls.push({ id: randomId(), at, ...call });
	});
}

/** Something is over for a session while the rest goes on: told once, as ended the moment it began. */
export async function noteStop(
	$: Api,
	why: MemoryNoteWhy,
	localId: string,
): Promise<void> {
	const at = await $.clock.now();
	await change($, (status) => {
		put(status, { id: randomId(), why, localId, at, lasts: 0 });
	});
}

/**
 * A pause or stop begins; while one of the same reason is in force it goes on. `lasts`: how long it is to take. Whether
 * it is news.
 */
export async function pauseBegins(
	$: Api,
	why: MemoryNoteWhy,
	localId?: string,
	lasts?: number,
): Promise<boolean> {
	const at = await $.clock.now();
	const inForce = (status: Status) => {
		const { open } = status;
		return (
			open?.why === why &&
			// a clock set back: one that begins after now is not in force
			open.at <= at &&
			(open.lasts === undefined || at < open.at + open.lasts)
		);
	};
	if (inForce(statusOf(await $.store.get(KEY)))) return false;
	await change($, (status) => {
		if (inForce(status)) return;
		end(status, at);
		const pause: Pause = {
			id: randomId(),
			why,
			at,
			...(localId === undefined ? {} : { localId }),
			...(lasts === undefined ? {} : { lasts }),
		};
		status.open = pause;
		put(status, pause);
	});
	return true;
}

/** What paused is over: a call was answered, neod is back (`only` "away"), or notes are off. */
export async function pauseEnds($: Api, only?: MemoryNoteWhy): Promise<void> {
	const { open } = statusOf(await $.store.get(KEY));
	if (!open || (only && open.why !== only)) return;
	const now = await $.clock.now();
	await change($, (status) => end(status, now));
}

/** What waits for neod, as it is sent, and how to forget it once neod has it; null when nothing waits. */
export async function waitingStatus(
	$: Api,
): Promise<{ request: NoteStatusRequest; sent: () => Promise<void> } | null> {
	const status = statusOf(await $.store.get(KEY));
	if (status.calls.length === 0 && status.pauses.length === 0) return null;
	const projects = await loadProjects($);
	// numbers of a folder go while it is answered Yes or Only facts, as the folder's content does
	const may = (localId: string | undefined) =>
		localId === undefined ||
		projects[localId]?.answer === "yes" ||
		projects[localId]?.answer === "facts";
	const now = await $.clock.now();
	const ago = (at: number) => Math.max(0, Math.round(now - at));
	const request: NoteStatusRequest = {
		v: 1,
		calls: status.calls
			.filter((call) => may(call.localId))
			.map(({ at, ...call }) => ({ ...call, ago: ago(at) })),
		pauses: status.pauses
			.filter((pause) => may(pause.localId))
			.map(({ at, lasts, ...pause }) => ({
				...pause,
				ago: ago(at),
				...(lasts === undefined ? {} : { lasts: Math.round(lasts) }),
			})),
	};
	const calls = new Set(status.calls.map((call) => call.id));
	const pauses = new Set(status.pauses.map((p) => `${p.id} ${p.lasts}`));
	return {
		request,
		sent: () =>
			change($, (held) => {
				held.calls = held.calls.filter((call) => !calls.has(call.id));
				// one that changed meanwhile is sent again
				held.pauses = held.pauses.filter(
					(p) => !pauses.has(`${p.id} ${p.lasts}`),
				);
			}),
	};
}

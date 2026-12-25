// What is typed for an entry's page before the page is there. It is kept in this browser until the page's kept copy holds
// it, or the server does, so that closing the panel, a reload or a page that could not be made loses nothing.
import {
	currentPlace,
	holdDraft,
	notifyUnsent,
	unsentRecords,
	whenPlaced,
} from "../editor/unsent";

const PREFIX = "neo.notes.entry-draft.";
const CLAIM = "neo.notes.draft-claim.";
/** A claim this old was left by a tab that is gone. */
const CLAIM_MS = 5000;

type Draft = {
	v: 2;
	text: string;
	databaseId: string;
	place?: string;
	at: number;
	/** It was typed into its page, which may or may not have reached the server. */
	sent?: boolean;
};

// Every box that takes text for an entry has a draft of its own (two blocks of a database, two tabs), so that one never
// writes over what another holds. They are all typed into the page, each once.
/** Also when the browser refuses to store: the draft then lasts as long as this window. */
const memory = new Map<string, Draft>();
/** Drafts the browser would not take: the window's copy is the newer one. */
const refused = new Set<string>();
/** Drafts that are in a page of this window and still stored, because nothing else holds them yet. */
const given = new Set<string>();
/** What this window last read or wrote under a name: only that is removed to make way. */
const known = new Map<string, string>();
/** The drafts this window wrote before it knew which Notes this is. */
const unplaced = new Set<string>();
whenPlaced((place) => {
	for (const name of unplaced) {
		const draft = stored(name);
		if (!draft || draft.place !== undefined) continue;
		if (refused.has(name)) memory.set(name, { ...draft, place });
		else put(name, JSON.stringify({ ...draft, place }));
	}
	unplaced.clear();
});
/** The boxes that are composing a character: what they hold is not taken over until they are done. */
const composing = new Set<string>();
/** The boxes of this window that are there now, and the draft each of them writes. */
const open = new Map<string, { entryId: string; box: string }>();

/** Entry ids hold no dot. A draft without a box is one of its own. */
const nameOf = (entryId: string, box: string) =>
	box === "" ? entryId : `${entryId}.${box}`;

function parse(raw: string | null): Draft | undefined {
	try {
		const value = JSON.parse(raw ?? "null") as Draft | null;
		return value?.v === 2 ? value : undefined;
	} catch {
		return undefined;
	}
}

function rawOf(name: string): string | null {
	try {
		return localStorage.getItem(PREFIX + name);
	} catch {
		return null;
	}
}

function stored(name: string): Draft | undefined {
	if (refused.has(name)) return memory.get(name);
	try {
		return parse(localStorage.getItem(PREFIX + name));
	} catch {
		return memory.get(name);
	}
}

function put(name: string, raw: string): boolean {
	try {
		localStorage.setItem(PREFIX + name, raw);
		known.set(name, raw);
		return true;
	} catch {
		return false;
	}
}

/** The draft of one box; empty for one that is in a page already. */
export function readDraft(entryId: string, box = ""): string {
	const name = nameOf(entryId, box);
	const raw = rawOf(name);
	if (raw !== null) known.set(name, raw);
	return given.has(name) ? "" : (stored(name)?.text ?? "");
}

/**
 * The draft a box writes: the oldest one that no other box of this window writes, so that what was typed before is shown
 * and goes on; else a new one. `id` names the box for as long as it is there.
 */
export function openBox(entryId: string, id: string): string {
	const has = open.get(id);
	if (has?.entryId === entryId) return has.box;
	const taken = new Set(
		[...open.values()]
			.filter((other) => other.entryId === entryId)
			.map((other) => other.box),
	);
	const left = draftsOf(entryId).find((draft) => !taken.has(draft.box));
	const box = left ? left.box : Math.random().toString(36).slice(2, 8);
	open.set(id, { entryId, box });
	return box;
}

/** The box is there (again). */
export function holdBox(entryId: string, id: string, box: string): void {
	open.set(id, { entryId, box });
}

export function closeBox(id: string): void {
	open.delete(id);
}

/**
 * Writes the draft of a box, and answers the name it has now. `kept` is false when this browser would not store it: it
 * is then only in this window, under a name no other tab has, so that it hides nothing another tab wrote.
 */
export function writeDraft(
	entryId: string,
	text: string,
	databaseId: string,
	box = "",
): { kept: boolean; box: string } {
	let name = nameOf(entryId, box);
	if (!text) {
		clearDraft(entryId, box, known.get(name));
		return { kept: true, box };
	}
	given.delete(name);
	const draft: Draft = {
		v: 2,
		text,
		databaseId,
		place: currentPlace(),
		at: Date.now(),
	};
	const raw = JSON.stringify(draft);
	if (draft.place === undefined) unplaced.add(name);
	let now = box;
	let kept = put(name, raw);
	const there = kept || refused.has(name) ? null : rawOf(name);
	if (there !== null) {
		// What is stored there is older than this text; it goes only if nobody else has written it since.
		if (there === known.get(name)) remove(name);
		now = Math.random().toString(36).slice(2, 8);
		name = nameOf(entryId, now);
		if (draft.place === undefined) unplaced.add(name);
		kept = put(name, raw);
	}
	if (kept) refused.delete(name);
	else {
		refused.add(name);
		memory.set(name, draft);
	}
	holdDraft(name, !kept);
	notifyUnsent();
	return { kept, box: now };
}

function remove(name: string): void {
	known.delete(name);
	try {
		localStorage.removeItem(PREFIX + name);
	} catch {
		// Nothing was stored.
	}
}

/** With `raw`, what is stored goes only if it is still that. */
export function clearDraft(entryId: string, box = "", raw?: string): void {
	const name = nameOf(entryId, box);
	memory.delete(name);
	refused.delete(name);
	given.delete(name);
	holdDraft(name, false);
	if (raw === undefined || rawOf(name) === raw) remove(name);
	notifyUnsent();
}

/**
 * It is in a page, but nothing is stored that holds it: it stays until the server does, and is not typed again. Answers
 * what is stored of it then.
 */
export function givenDraft(entryId: string, box = ""): string | undefined {
	const name = nameOf(entryId, box);
	given.add(name);
	const draft = stored(name);
	if (!draft) return;
	// Marked for the next visit. Without the id of the Notes it is smaller than it was, so a full storage takes it.
	const { place: _, ...rest } = draft;
	if (!refused.has(name)) put(name, JSON.stringify({ ...rest, sent: true }));
	return rawOf(name) ?? undefined;
}

export function setComposing(entryId: string, box: string, on: boolean): void {
	if (on) composing.add(nameOf(entryId, box));
	else composing.delete(nameOf(entryId, box));
}

export const isComposing = (entryId: string, box: string) =>
	composing.has(nameOf(entryId, box));

/** The drafts of an entry that are in no page yet, the oldest first. */
export function draftsOf(entryId: string): KeptDraft[] {
	return drafts()
		.filter(
			(draft) =>
				draft.entryId === entryId && !given.has(nameOf(entryId, draft.box)),
		)
		.sort((a, b) => a.at - b.at);
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Runs `hand` while no other tab does the same for this entry. `hand` reads the draft and gives it on in one go, so a tab
 * that dies leaves the draft either where it was or with what took it over.
 */
export async function claimDraft(
	entryId: string,
	hand: () => void,
): Promise<void> {
	const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
	if (locks) {
		await locks.request(`${PREFIX}${entryId}`, hand);
		return;
	}
	// Without Web Locks (plain http): write a claim, wait, and go on only if it is still this one.
	const key = CLAIM + entryId;
	const tab = Math.random().toString(36).slice(2);
	for (;;) {
		let mine = false;
		try {
			const claim = JSON.parse(localStorage.getItem(key) ?? "null") as {
				tab: string;
				at: number;
			} | null;
			// One dated far ahead is from a clock that was set back since: nobody holds it.
			if (!claim || Math.abs(Date.now() - claim.at) >= CLAIM_MS) {
				localStorage.setItem(key, JSON.stringify({ tab, at: Date.now() }));
				await pause(50);
				mine = parseTab(localStorage.getItem(key)) === tab;
			}
		} catch {
			// No storage to claim in: nothing another tab could read either.
			mine = true;
		}
		if (mine) break;
		await pause(100);
	}
	try {
		hand();
	} finally {
		try {
			localStorage.removeItem(key);
		} catch {
			// Nothing was stored.
		}
	}
}

const parseTab = (raw: string | null): string | undefined =>
	(JSON.parse(raw ?? "null") as { tab?: string } | null)?.tab;

export type KeptDraft = Draft & {
	entryId: string;
	box: string;
	/** What is stored of it; absent when only this window holds it. */
	raw?: string;
};

/** Every draft of this browser, with what says where it belongs. */
export function drafts(): KeptDraft[] {
	const found = new Map<string, Draft & { raw?: string }>();
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (!key?.startsWith(PREFIX)) continue;
			const raw = localStorage.getItem(key) ?? undefined;
			const draft = parse(raw ?? null);
			if (draft) found.set(key.slice(PREFIX.length), { ...draft, raw });
		}
	} catch {
		// Nothing is stored here.
	}
	for (const name of refused) {
		const draft = memory.get(name);
		if (draft) found.set(name, draft);
	}
	return [...found].map(([name, draft]) => {
		const [entryId = "", box = ""] = name.split(".");
		return { ...draft, entryId, box };
	});
}

/** The entries of this database with text typed here that may not be in their page yet. */
export function waitingEntries(databaseId: string): string[] {
	const found = new Set<string>();
	for (const record of unsentRecords()) {
		if (record.databaseId !== databaseId || !record.entryId) continue;
		if (!record.refused && !record.stale) found.add(record.entryId);
	}
	for (const draft of drafts())
		if (draft.databaseId === databaseId) found.add(draft.entryId);
	return [...found];
}

/** For tests: what only this window knows is forgotten, as by a reload. */
export function forgetWindow(): void {
	given.clear();
	for (const name of refused) holdDraft(name, false);
	known.clear();
	unplaced.clear();
	composing.clear();
	memory.clear();
	refused.clear();
	open.clear();
}

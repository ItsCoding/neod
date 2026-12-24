// What is typed for an entry's page before the page is there. It is kept in this browser until the page's kept copy holds
// it, or the server does, so that closing the panel, a reload or a page that could not be made loses nothing.
import {
	currentPlace,
	isElsewhere,
	notifyUnsent,
	unsentRecords,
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
};

/** Also when the browser refuses to store: the draft then lasts as long as this window. */
const memory = new Map<string, Draft>();
/** Drafts the browser would not take: the window's copy is the newer one. */
const refused = new Set<string>();
/** Drafts that are in a page of this window and still stored, because nothing else holds them yet. */
const given = new Set<string>();

function parse(raw: string | null): Draft | undefined {
	try {
		const value = JSON.parse(raw ?? "null") as Draft | null;
		return value?.v === 2 ? value : undefined;
	} catch {
		return undefined;
	}
}

function stored(entryId: string): Draft | undefined {
	if (refused.has(entryId)) return memory.get(entryId);
	try {
		return parse(localStorage.getItem(PREFIX + entryId));
	} catch {
		return memory.get(entryId);
	}
}

/** The draft of an entry; empty for one that is in a page already, or that was typed into another neod. */
export function readDraft(entryId: string): string {
	const draft = stored(entryId);
	return !draft || given.has(entryId) || isElsewhere(draft) ? "" : draft.text;
}

/** False when this browser would not store it. */
export function writeDraft(
	entryId: string,
	text: string,
	databaseId: string,
): boolean {
	if (!text) {
		clearDraft(entryId);
		return true;
	}
	given.delete(entryId);
	const draft: Draft = {
		v: 2,
		text,
		databaseId,
		place: currentPlace(),
		at: Date.now(),
	};
	memory.set(entryId, draft);
	let kept = true;
	try {
		localStorage.setItem(PREFIX + entryId, JSON.stringify(draft));
		refused.delete(entryId);
	} catch {
		refused.add(entryId);
		kept = false;
	}
	notifyUnsent();
	return kept;
}

export function clearDraft(entryId: string): void {
	memory.delete(entryId);
	refused.delete(entryId);
	given.delete(entryId);
	try {
		localStorage.removeItem(PREFIX + entryId);
	} catch {
		// Nothing was stored.
	}
	notifyUnsent();
}

/** It is in a page, but nothing is stored that holds it: it stays until the server does, and is not typed again. */
export function givenDraft(entryId: string): void {
	given.add(entryId);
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
		try {
			const claim = JSON.parse(localStorage.getItem(key) ?? "null") as {
				tab: string;
				at: number;
			} | null;
			if (!claim || claim.tab === tab || Date.now() - claim.at >= CLAIM_MS) {
				localStorage.setItem(key, JSON.stringify({ tab, at: Date.now() }));
				await pause(50);
				if (parseTab(localStorage.getItem(key)) !== tab) continue;
				try {
					hand();
				} finally {
					localStorage.removeItem(key);
				}
				return;
			}
		} catch {
			// No storage to claim in: nothing another tab could read either.
			hand();
			return;
		}
		await pause(100);
	}
}

const parseTab = (raw: string | null): string | undefined =>
	(JSON.parse(raw ?? "null") as { tab?: string } | null)?.tab;

/** Every draft of this browser, with what says where it belongs. */
export function drafts(): (Draft & { entryId: string })[] {
	const found = new Map<string, Draft>();
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (!key?.startsWith(PREFIX)) continue;
			const draft = parse(localStorage.getItem(key));
			if (draft) found.set(key.slice(PREFIX.length), draft);
		}
	} catch {
		// Nothing is stored here.
	}
	for (const entryId of refused) {
		const draft = memory.get(entryId);
		if (draft) found.set(entryId, draft);
	}
	return [...found].map(([entryId, draft]) => ({ ...draft, entryId }));
}

/** The entries of this database with text typed here that may not be in their page yet. */
export function waitingEntries(databaseId: string): string[] {
	const found = new Set<string>();
	for (const record of unsentRecords()) {
		if (record.databaseId !== databaseId || !record.entryId) continue;
		if (!record.refused && !record.stale && !isElsewhere(record))
			found.add(record.entryId);
	}
	for (const draft of drafts())
		if (draft.databaseId === databaseId && !isElsewhere(draft))
			found.add(draft.entryId);
	return [...found];
}

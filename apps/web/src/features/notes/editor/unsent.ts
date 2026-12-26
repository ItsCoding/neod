// What was typed into a page and that the server has not confirmed, kept in this browser until the server says it holds it.
// Only that is kept: the difference to the state the server is known to have, that state, the words as they can be read,
// and which Notes they belong to. Nothing of the page as the server has it stays here. Every tab keeps its own copy, so
// that two tabs never write over each other.
//
// A copy goes into a page only when the server still has what the text was typed onto, and only as a whole: nothing of it
// may wait for data the page does not have, and no typed letter may vanish into something that was removed meanwhile.
// Otherwise it stays, and is offered to be copied.
//
// It is the owner's text, like the drafts of entry pages: signing out does not remove it, and it is gone once it is sent.
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import * as encoding from "lib0/encoding";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { onceAllowedMore } from "@/lib/allowed-more";
import {
	type Backoff,
	KEPT,
	NotesProvider,
	notesSocketUrl,
	type SocketLike,
} from "./collab";

const PREFIX = "neo.notes.unsent.";
const VERSION = 2;
/** A copy is written at once, and then at most this often while the typing goes on. */
const WRITE_GAP_MS = 250;
/** A write that took long (a page with a long past) is followed by a longer gap: ten times what it took, to this. */
const WRITE_GAP_MAX_MS = 2000;
/** How long after the last change the server is asked what it holds. It ignores a second question within one second. */
const ASK_MS = 1200;
const ASK_MAX_MS = 30_000;

/** Where an entry's page belongs: the database loads the entry to send its text. */
export type KeptFor = { databaseId: string; entryId: string };

/** How far each writer's part of a document goes. */
export type Vector = ReadonlyMap<number, number>;

type Stored = Partial<KeptFor> & {
	v: typeof VERSION;
	/** The Notes it was typed into; absent when that was not known yet. */
	place?: string;
	/** What the server was known to have; the update builds on it. */
	base: [number, number][];
	update: string;
	/** The words that are typed here and not on the server, one line per block. */
	text: string;
	at: number;
	/** It also holds deletions that the server does not have. */
	cut?: boolean;
	/** The server refused it as too large: it is not applied again, only offered to be copied. */
	refused?: boolean;
	/** It no longer fits the server's page: never applied, only offered to be copied. */
	stale?: boolean;
	/** The lines, by their place in the document, whose tick the server does not have. */
	ticks?: [number, number][];
};

export type UnsentRecord = Stored & {
	key: string;
	noteId: string;
	raw: string;
};

let place: string | undefined;

const listeners = new Set<() => void>();
const changed = () => {
	for (const listener of listeners) listener();
};

export { changed as notifyUnsent };

/** Pages whose changes the server says it drops: what is kept of them is shown as not sent. */
const noChanges = new Set<string>();
export const takesNoChanges = (noteId: string) => noChanges.has(noteId);
export function setNoChanges(noteId: string, on: boolean): void {
	if (noChanges.has(noteId) === on) return;
	if (on) noChanges.add(noteId);
	else noChanges.delete(noteId);
	changed();
}

/** What this window kept before it knew which Notes this is: told when it does, to say so on it. */
const placed: ((place: string) => void)[] = [];
export const whenPlaced = (stamp: (place: string) => void) =>
	placed.push(stamp);
/** The copies this window wrote without it. */
const unplaced = new Set<string>();
whenPlaced((at) => {
	for (const key of unplaced) {
		const raw = read(key);
		if (raw === null) continue;
		const value = JSON.stringify({ ...JSON.parse(raw), place: at });
		try {
			localStorage.setItem(key, value);
			holdInWindow(key, null);
		} catch {
			// This window's own copy.
			holdInWindow(key, value);
		}
	}
	unplaced.clear();
});

/**
 * Which Notes this is (`notes.status`); a copy made for another one is neither sent nor shown. A window keeps the first it
 * hears: a tab left open while neod was replaced does not put the new one's id on its text.
 */
export function setPlace(next: string | undefined): void {
	if (place === next || (place !== undefined && next !== undefined)) return;
	place = next;
	if (next !== undefined) for (const stamp of placed) stamp(next);
	changed();
}

export const currentPlace = () => place;

/**
 * Asked only of what is for a page (or database) this Notes does not have: page ids are random and exist in one Notes,
 * so what is for one that is here belongs here, whatever it says.
 */
export const isElsewhere = (kept: { place?: string }) =>
	kept.place === undefined || kept.place !== place;

/** Told when a copy appears, changes or goes, in this tab or another one. */
export function watchUnsent(listener: () => void): () => void {
	listeners.add(listener);
	window.addEventListener("storage", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", listener);
	};
}

/**
 * Copies the browser would not store (it is full, or blocked): they last as long as the window, and are read, sent and
 * shown like the stored ones.
 */
const inWindow = new Map<string, string>();
const stay = (event: Event) => event.preventDefault();

/** The drafts of entry pages that are only in this window, by their names. */
const draftsInWindow = new Set<string>();

/** Keeps `raw` under `key` in this window, or forgets it. */
function holdInWindow(key: string, raw: string | null): void {
	if (raw === null) inWindow.delete(key);
	else inWindow.set(key, raw);
	askBeforeClosing();
}

/** A draft that only this window holds, or no more. */
export function holdDraft(name: string, held: boolean): void {
	if (held) draftsInWindow.add(name);
	else draftsInWindow.delete(name);
	askBeforeClosing();
}

/** The window asks before it closes while there is text that only it holds. */
function askBeforeClosing(): void {
	if (typeof window === "undefined") return;
	if (onlyInWindow()) window.addEventListener("beforeunload", stay);
	else window.removeEventListener("beforeunload", stay);
}

/** Whether some text is only in this window. */
export const onlyInWindow = () => inWindow.size > 0 || draftsInWindow.size > 0;

export function unsentRecords(noteId?: string): UnsentRecord[] {
	const all = new Map<string, string>();
	const found: UnsentRecord[] = [];
	const old: string[] = [];
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (!key?.startsWith(PREFIX)) continue;
			const raw = localStorage.getItem(key);
			if (raw !== null) all.set(key, raw);
		}
	} catch {
		// This browser gives no storage.
	}
	// What only the window holds is newer than what is stored under its key.
	for (const [key, raw] of inWindow) all.set(key, raw);
	for (const [key, raw] of all) {
		const note = key.slice(PREFIX.length).split(".")[0] ?? "";
		if (noteId !== undefined && note !== noteId) continue;
		try {
			const value = JSON.parse(raw) as Stored;
			if (value?.v === VERSION)
				found.push({ ...value, key, noteId: note, raw });
			// The first form held the whole page: it is not kept, and never sent.
			else if ((value as { v?: unknown })?.v === 1) old.push(key);
		} catch {
			// Not a copy of ours.
		}
	}
	for (const key of old) remove(key);
	return found.sort((a, b) => a.at - b.at);
}

/** What is kept under `key` now. */
function read(key: string): string | null {
	const held = inWindow.get(key);
	if (held !== undefined) return held;
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function remove(key: string): void {
	holdInWindow(key, null);
	try {
		localStorage.removeItem(key);
	} catch {
		// Nothing is stored.
	}
}

const bytesOf = (update: string) =>
	Uint8Array.from(atob(update), (c) => c.charCodeAt(0));

function textOf(update: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < update.length; i += 0x8000)
		binary += String.fromCharCode(...update.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** Removes a copy that nobody has written since it was read. */
function removeUnchanged(key: string, raw: string): void {
	if (read(key) === raw) remove(key);
}

/** Removes these copies, unless they were written since. */
export function discardRecords(records: readonly UnsentRecord[]): void {
	for (const record of records) {
		removeUnchanged(record.key, record.raw);
		stopSender(record.noteId);
	}
	changed();
}

/** The words that are kept of a page that is here. */
export function unsentText(noteId: string): string {
	const texts = unsentRecords(noteId)
		.map((record) => record.text)
		.filter(Boolean);
	return [...new Set(texts)].join("\n");
}

type Range = { client: number; clock: number; end: number };
type Item = {
	id: { client: number; clock: number };
	length: number;
	deleted: boolean;
	right: Item | null;
	content: { str?: string; type?: object };
};

/** What `doc` holds of typed letters beyond `held`: where they are, and on request the words, one line per block. */
function typedBeyond(doc: Y.Doc, held: Vector) {
	const ranges: Range[] = [];
	const parts: string[] = [];
	const walk = (type: object) => {
		let item = (type as unknown as { _start: Item | null })._start;
		for (; item; item = item.right) {
			if (item.deleted) continue;
			const { str, type: nested } = item.content;
			if (str !== undefined) {
				const { client, clock } = item.id;
				const from = Math.max(clock, held.get(client) ?? 0);
				if (from >= clock + item.length) continue;
				parts.push(from === clock ? str : str.slice(from - clock));
				ranges.push({ client, clock: from, end: clock + item.length });
			} else if (nested) {
				const before = parts.length;
				walk(nested);
				// A mention or a formula in a line is part of that line.
				if ((nested as Y.XmlText).getAttribute?.("neoInline")) continue;
				// A block with typed words in it is a line of its own.
				if (parts.length === before) continue;
				if (before > 0 && parts[before - 1] !== "\n")
					parts.splice(before, 0, "\n");
				if (parts[parts.length - 1] !== "\n") parts.push("\n");
			}
		}
	};
	walk(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText));
	const text = () =>
		parts
			.join("")
			.replace(/\n{2,}/g, "\n")
			.trim();
	return { text, ranges };
}

type Tick = { line: [number, number]; words: string };

/** The ticks and unticks beyond `held` on lines that the server had by then. */
function ownTicks(doc: Y.Doc, held: Vector): Tick[] {
	const ticks: Tick[] = [];
	const had = ({ client, clock }: Item["id"]) =>
		clock < (held.get(client) ?? 0);
	const textOf = (type: object): string => {
		let text = "";
		let item = (type as unknown as { _start: Item | null })._start;
		for (; item; item = item.right)
			if (!item.deleted)
				text +=
					item.content.str ??
					(item.content.type ? textOf(item.content.type) : "");
		return text;
	};
	const walk = (type: object) => {
		let item = (type as unknown as { _start: Item | null })._start;
		for (; item; item = item.right) {
			const nested = item.content.type;
			if (item.deleted || !nested) continue;
			const tick = (nested as unknown as Y.AbstractType<unknown>)._map.get(
				"checked",
			);
			if (tick && !tick.deleted && !had(tick.id) && had(item.id))
				ticks.push({
					line: [item.id.client, item.id.clock],
					words: `${tick.content.getContent()[0] ? "Ticked" : "Unticked"}: ${textOf(nested)}`,
				});
			walk(nested);
		}
	};
	walk(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText));
	return ticks;
}

/** Whether this line is gone from `doc`. */
const tickGone = (doc: Y.Doc, [client, clock]: Tick["line"]) =>
	Y.getItem(doc.store, Y.createID(client, clock)).deleted;

/** Whether the line (or a block around it) that held this text is gone. Asked before Yjs clears what was deleted. */
function lineGone(doc: Y.Doc, { client, clock }: Range): boolean {
	let type = (
		Y.getItem(doc.store, Y.createID(client, clock)) as unknown as Y.Item
	).parent;
	for (;;) {
		const item = (type as { _item?: Y.Item | null } | null)?._item;
		if (!item) return false;
		if (item.deleted) return true;
		type = item.parent;
	}
}

/** The places of each writer, sorted, and joined where they touch: each question then is one search. */
type Spans = Map<number, Range[]>;

function spansOf(ranges: Iterable<Range>): Spans {
	const spans: Spans = new Map();
	for (const range of ranges) {
		const of = spans.get(range.client);
		if (of) of.push({ ...range });
		else spans.set(range.client, [{ ...range }]);
	}
	for (const [client, of] of spans) {
		of.sort((a, b) => a.clock - b.clock);
		const joined: Range[] = [];
		for (const range of of) {
			const last = joined[joined.length - 1];
			if (last && range.clock <= last.end)
				last.end = Math.max(last.end, range.end);
			else joined.push(range);
		}
		spans.set(client, joined);
	}
	return spans;
}

/** Whether every place of `wanted` is among `spans`. */
function covers(spans: Spans, wanted: Range): boolean {
	const of = spans.get(wanted.client) ?? [];
	// the last span that starts at or before it
	let low = 0;
	let high = of.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if ((of[middle] as Range).clock <= wanted.clock) low = middle + 1;
		else high = middle;
	}
	const span = of[low - 1];
	return span !== undefined && span.end >= wanted.end;
}

const vectorBytes = (vector: Vector) => {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, vector.size);
	for (const [client, clock] of vector) {
		encoding.writeVarUint(encoder, client);
		encoding.writeVarUint(encoder, clock);
	}
	return encoding.toUint8Array(encoder);
};

/** The parts of `all` that are not in `known`. */
function without(all: Spans, known: Spans): Spans {
	const left: Spans = new Map();
	for (const [client, ranges] of all) {
		const out: Range[] = [];
		const gone = known.get(client) ?? [];
		let next = 0;
		for (const range of ranges) {
			let from = range.clock;
			while (next < gone.length && (gone[next] as Range).end <= from) next++;
			for (let i = next; i < gone.length; i++) {
				const cut = gone[i] as Range;
				if (cut.clock >= range.end) break;
				if (cut.clock > from) out.push({ client, clock: from, end: cut.clock });
				from = Math.max(from, cut.end);
			}
			if (from < range.end) out.push({ client, clock: from, end: range.end });
		}
		if (out.length > 0) left.set(client, out);
	}
	return left;
}

/** Deletions as an update of Yjs carries them at its end. */
function deletionBytes(spans: Spans): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, spans.size);
	for (const [client, ranges] of spans) {
		encoding.writeVarUint(encoder, client);
		encoding.writeVarUint(encoder, ranges.length);
		for (const range of ranges) {
			encoding.writeVarUint(encoder, range.clock);
			encoding.writeVarUint(encoder, range.end - range.clock);
		}
	}
	return encoding.toUint8Array(encoder);
}

type Deleted = ReadonlyMap<number, readonly { clock: number; len: number }[]>;

const rangesOf = (deleted: Deleted): Range[] => {
	const ranges: Range[] = [];
	for (const [client, items] of deleted)
		for (const { clock, len } of items)
			ranges.push({ client, clock, end: clock + len });
	return ranges;
};

/** What the server was known to have: how far each writer goes, and what is deleted there. */
export type Known = { vector: Vector; deleted: readonly Range[] };

/**
 * The update from what the server has to `doc`. Yjs writes every deletion the document ever saw into an update; only
 * those the server has not reported stay, so that the copy stays small and never deletes again what was brought back.
 */
function beyond(doc: Y.Doc, known: Known) {
	const update = Y.encodeStateAsUpdate(doc, vectorBytes(known.vector));
	if (doc.store.pendingStructs || doc.store.pendingDs)
		return { update, cut: true };
	const all: Spans = new Map();
	for (const [client, items] of Y.createDeleteSetFromStructStore(doc.store)
		.clients)
		all.set(
			client,
			items.map((d) => ({ client, clock: d.clock, end: d.clock + d.len })),
		);
	const left = without(all, spansOf(known.deleted));
	const head = update.subarray(0, update.length - deletionBytes(all).length);
	const tail = deletionBytes(left);
	const out = new Uint8Array(head.length + tail.length);
	out.set(head);
	out.set(tail, head.length);
	return { update: out, cut: left.size > 0 };
}

const contains = (has: Vector, wanted: Iterable<[number, number]>) => {
	for (const [client, clock] of wanted)
		if ((has.get(client) ?? 0) < clock) return false;
	return true;
};

/**
 * Whether these deletions take away a block, at any depth (a line in a tab or a table cell, a whole tab), that holds
 * something they do not name: somebody's text that the removing tab never saw would go with it. (The server asks the
 * same of a socket's update, version-keeper.ts.)
 */
function takesUnseen(
	doc: Y.Doc,
	ds: ReturnType<typeof Y.decodeUpdate>["ds"],
): boolean {
	if (ds.clients.size === 0) return false;
	const spans = spansOf(
		[...ds.clients].flatMap(([client, items]) =>
			items.map((d) => ({ client, clock: d.clock, end: d.clock + d.len })),
		),
	);
	const named = ({ client }: Y.ID, clock: number) =>
		covers(spans, { client, clock, end: clock + 1 });
	// What goes: all of it must be named. What stays: only its blocks are looked into.
	const look = (type: Y.AbstractType<unknown>, goes: boolean): boolean => {
		for (let item = type._start; item; item = item.right) {
			if (item.deleted || !item.countable) continue;
			const { id, length } = item;
			if (goes && !(named(id, id.clock) && named(id, id.clock + length - 1)))
				return true;
			if (
				item.content instanceof Y.ContentType &&
				look(item.content.type, goes || named(id, id.clock))
			)
				return true;
		}
		return false;
	};
	const page = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	return look(page as unknown as Y.AbstractType<unknown>, false);
}

/**
 * Whether the copy can go into `doc` as it is: the server, or the document it is about to get, has what it builds on,
 * nothing of it would wait for data that is missing, and every letter of it that is new here would be in the page to read.
 */
export function fits(doc: Y.Doc, server: Vector, record: Stored): boolean {
	// What the document holds beyond the server's word came from the server or goes there on the same connection.
	const has = new Map(server);
	for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc)))
		has.set(client, Math.max(clock, has.get(client) ?? 0));
	if (!contains(has, record.base)) return false;
	const update = bytesOf(record.update);
	const trial = new Y.Doc();
	try {
		Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
		Y.applyUpdate(trial, update);
		if (trial.store.pendingStructs || trial.store.pendingDs) return false;
		const { structs, ds } = Y.decodeUpdate(update);
		// Each letter the copy brings is to be read in the page, or was deleted again by the copy itself.
		const there = typedBeyond(trial, new Map()).ranges;
		for (const [client, items] of ds.clients)
			for (const d of items)
				there.push({ client, clock: d.clock, end: d.clock + d.len });
		const spans = spansOf(there);
		if (takesUnseen(doc, ds)) return false;
		for (const struct of structs) {
			const item = struct as unknown as Item;
			if (item.content?.str === undefined) continue;
			const { client, clock } = item.id;
			const from = Math.max(clock, has.get(client) ?? 0);
			const end = clock + item.length;
			if (from < end && !covers(spans, { client, clock: from, end }))
				return false;
		}
		// A tick says nothing in a line that was taken away elsewhere.
		for (const line of record.ticks ?? [])
			if (
				tickGone(trial, line) &&
				!covers(spans, { client: line[0], clock: line[1], end: line[1] + 1 })
			)
				return false;
		return true;
	} catch {
		return false;
	} finally {
		trial.destroy();
	}
}

/** The copy that one open document keeps. */
export function createKeeper(
	ydoc: Y.Doc,
	noteId: string,
	{
		belongsTo,
		onStored,
		held: before,
	}: {
		belongsTo?: KeptFor;
		/** Whether the last write went through. */
		onStored?: (stored: boolean) => void;
		/** What the server was known to have of the document this one continues. */
		held?: Known;
	} = {},
) {
	const key = `${PREFIX}${noteId}.${Math.random().toString(36).slice(2, 10)}`;
	/** Copies of other tabs and earlier visits that are in this document now: key to what was read. */
	const absorbed = new Map<string, string>();
	/** What the server has had at any time, as far as this document knows. */
	const held = new Map<number, number>(before?.vector);
	/** `held` as it was before the message now being applied, which already says what it takes away. */
	let heldBefore = held;
	/** The same for deletions, joined now and then. */
	let deleted: Range[] = [...(before?.deleted ?? [])];
	let joined = deleted.length;
	const gone = (more: Range[]) => {
		for (const range of more) deleted.push(range);
		if (deleted.length <= 2 * joined + 1000) return;
		deleted = [...spansOf(deleted).values()].flat();
		joined = deleted.length;
	};
	/** The entry whose page this is; a copy that is taken over says it too. */
	let owner = belongsTo;
	/** What it has now; null until it has said so. */
	let server: Map<number, number> | null = null;
	let own = false;
	const waiting: (() => void)[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	let wrote = Number.NEGATIVE_INFINITY;
	let gap = WRITE_GAP_MS;

	/** False when only the window holds it now. */
	const store = (at: string, value: Stored): boolean => {
		const raw = JSON.stringify(value);
		if (value.place === undefined) unplaced.add(at);
		try {
			localStorage.setItem(at, raw);
			holdInWindow(at, null);
			return true;
		} catch {
			holdInWindow(at, raw);
			return false;
		}
	};

	const record = (text: string): Stored => {
		const { update, cut } = beyond(ydoc, { vector: held, deleted });
		const ticks = ownTicks(ydoc, held).map((tick) => tick.line);
		return {
			v: VERSION,
			...owner,
			place,
			base: [...held],
			update: textOf(update),
			text,
			at: Date.now(),
			...(cut ? { cut } : null),
			...(ticks.length > 0 ? { ticks } : null),
		};
	};

	const write = (refused = false): boolean => {
		clearTimeout(timer);
		timer = undefined;
		wrote = Date.now();
		const from = performance.now();
		const stored = store(key, {
			...record(
				[
					typedBeyond(ydoc, held).text(),
					...ownTicks(ydoc, held).map((tick) => tick.words),
				]
					.filter(Boolean)
					.join("\n"),
			),
			...(refused ? { refused } : null),
		});
		gap = Math.min(
			WRITE_GAP_MAX_MS,
			Math.max(WRITE_GAP_MS, 10 * (performance.now() - from)),
		);
		// What was taken over is in this copy now.
		for (const [other, raw] of absorbed)
			if (stored) removeUnchanged(other, raw);
		if (stored) absorbed.clear();
		onStored?.(stored);
		changed();
		return stored;
	};

	/** Words the page lost before the server had them: kept apart, to be copied. */
	const keepLost = (text: string) => {
		if (!text) return;
		const lost = { ...record(text), update: "", cut: false, stale: true };
		// One of its own each time: a later loss does not write over an earlier one.
		const at = `${key}.lost-${Math.random().toString(36).slice(2, 8)}`;
		onStored?.(store(at, lost));
		changed();
	};

	return {
		/** The state or the changes the server sent. `all`: its whole state vector. */
		serverHas(vector: Vector, all: boolean, removed?: Deleted) {
			heldBefore = new Map(held);
			if (removed) gone(rangesOf(removed));
			const now = all || !server ? new Map<number, number>() : server;
			for (const [client, clock] of vector)
				now.set(client, Math.max(clock, now.get(client) ?? 0));
			server = now;
			for (const [client, clock] of vector)
				held.set(client, Math.max(clock, held.get(client) ?? 0));
		},
		get held(): Known {
			return { vector: held, deleted };
		},
		/** Puts the copies of this page into the document, once the server has said what it has. True when there was one. */
		load(): boolean {
			if (!server) return false;
			let any = false;
			let left = unsentRecords(noteId).filter(
				(kept) =>
					!kept.refused &&
					!kept.stale &&
					kept.key !== key &&
					absorbed.get(kept.key) !== kept.raw,
			);
			// One copy can build on what another brings: as long as one more goes in.
			for (let more = true; more; ) {
				more = false;
				left = left.filter((kept) => {
					if (!server || !fits(ydoc, server, kept)) return true;
					Y.applyUpdate(ydoc, bytesOf(kept.update), KEPT);
					const { databaseId, entryId } = kept;
					if (databaseId && entryId) owner ??= { databaseId, entryId };
					absorbed.set(kept.key, kept.raw);
					any = more = true;
					return false;
				});
			}
			for (const { key: at, noteId: _, raw, ...value } of left) {
				// Another tab may have written or removed it since it was read.
				if (read(at) !== raw) continue;
				const mark = { ...value, stale: true };
				// Another tab's copy is never held in this window: its newer ones would be hidden behind it.
				if (inWindow.has(at)) store(at, mark);
				else
					try {
						localStorage.setItem(at, JSON.stringify(mark));
					} catch {
						// Not marked: it is looked at again next time.
						continue;
					}
				changed();
			}
			return any;
		},
		/**
		 * A change from the server is about to take effect; answers what to call after it. `inSync`: what counts is what was
		 * confirmed before this message, and only text that goes with its whole line: letters another device takes out of a
		 * line that stays are its ordinary editing.
		 */
		watchLoss(inSync = false): (() => void) | undefined {
			if (!own && absorbed.size === 0) return;
			const was = typedBeyond(ydoc, inSync ? heldBefore : held);
			const ticks = ownTicks(ydoc, inSync ? heldBefore : held);
			if (was.ranges.length === 0 && ticks.length === 0) return;
			// Read before the change: afterwards they may be gone.
			const words = was.text();
			return () => {
				const now = spansOf(typedBeyond(ydoc, new Map()).ranges);
				const lost = was.ranges.filter((range) => !covers(now, range));
				const textLost = lost.some((range) => !inSync || lineGone(ydoc, range));
				const unticked = ticks.filter((tick) => tickGone(ydoc, tick.line));
				keepLost(
					[textLost ? words : "", ...unticked.map((tick) => tick.words)]
						.filter(Boolean)
						.join("\n"),
				);
			};
		},
		/** Something was typed. */
		typed() {
			own = true;
			if (timer !== undefined) return;
			// Never longer than one gap, also when the clock was set back.
			const wait = Math.min(wrote + gap - Date.now(), gap);
			if (wait <= 0) write();
			else timer = setTimeout(write, wait);
		},
		/** Writes what still waits to be written (the tab is going). */
		flush() {
			if (timer !== undefined) write();
		},
		/** Writes now, whatever waits; false when there is nothing typed here or this browser would not take it. */
		store: () => own && write(),
		/** Calls `then` once, when the server next holds everything. */
		onHeld(then: () => void) {
			waiting.push(then);
		},
		/** The server holds everything that is in the document. */
		confirmed() {
			clearTimeout(timer);
			timer = undefined;
			for (const [client, clock] of Y.decodeStateVector(
				Y.encodeStateVector(ydoc),
			))
				held.set(client, Math.max(clock, held.get(client) ?? 0));
			gone(rangesOf(Y.createDeleteSetFromStructStore(ydoc.store).clients));
			for (const [other, raw] of absorbed) removeUnchanged(other, raw);
			absorbed.clear();
			if (own) remove(key);
			own = false;
			onStored?.(true);
			for (const then of waiting.splice(0)) then();
			changed();
		},
		refused() {
			if (own || absorbed.size > 0) write(true);
		},
		/** Whether something here may not be on the server. */
		get pending() {
			return own || absorbed.size > 0;
		},
	};
}

/** Asks the server, after a pause and then ever more rarely, until it has confirmed. */
export function createAsker(ask: () => void, pending: () => boolean) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let wait = ASK_MS;
	const stop = () => clearTimeout(timer);
	const run = () => {
		if (!pending()) return;
		ask();
		wait = Math.min(ASK_MAX_MS, wait * 2);
		timer = setTimeout(run, wait);
	};
	return {
		soon() {
			stop();
			wait = ASK_MS;
			timer = setTimeout(run, wait);
		},
		stop,
	};
}

export type SendOptions = {
	createSocket?: (url: string) => SocketLike;
	backoff?: Backoff;
	url?: string;
};

const senders = new Map<string, () => void>();
/**
 * A server that refuses the connection (signed out meanwhile) looks like none at all. The sender of a closed page gives
 * up after this many tries in a row, some minutes; the copy stays, and goes when the page is next opened.
 */
const SEND_TRIES = 30;

export function stopSender(noteId: string): void {
	senders.get(noteId)?.();
}

/** Ends every sender and forgets what only this window holds, as closing it would. */
export function stopSenders(): void {
	for (const stop of [...senders.values()]) stop();
	for (const key of [...inWindow.keys()]) holdInWindow(key, null);
}

/**
 * Sends what is kept of a page whose editor was closed before the server had it, without showing anything. It ends when the
 * server has it, or when the page cannot take it (the copy stays then).
 */
export function sendKept(noteId: string, options: SendOptions = {}): void {
	stopSender(noteId);
	let end = () => {};
	// One tick later: an editor that opens the same page at once takes over before anything is connected.
	const start = setTimeout(() => {
		if (!unsentRecords(noteId).some((r) => !r.refused && !r.stale)) {
			senders.delete(noteId);
			return;
		}
		const doc = new Y.Doc();
		const keeper = createKeeper(doc, noteId);
		const awareness = new Awareness(doc);
		// Nobody is in the page: no cursor for the others.
		awareness.setLocalState(null);
		let ask = () => {};
		const asker = createAsker(
			() => ask(),
			() => keeper.pending,
		);
		const connect =
			options.createSocket ??
			((url: string) => new WebSocket(url) as unknown as SocketLike);
		let tries = 0;
		const provider = new NotesProvider({
			doc,
			awareness,
			options: {
				url: options.url ?? notesSocketUrl(noteId),
				createSocket: (url) => {
					if (++tries >= SEND_TRIES) setTimeout(() => stopSender(noteId), 0);
					return connect(url);
				},
				backoff: options.backoff,
				connected: (question) => {
					ask = question;
				},
				serverHas: keeper.serverHas,
				onAccess: (may) => setNoChanges(noteId, !may),
				onHeld: () => {
					keeper.confirmed();
					stopSender(noteId);
				},
				onState: (state) => {
					asker.stop();
					if (state === "synced") {
						tries = 0;
						// Now the page is here, and what the server has of it is known.
						if (keeper.load() || keeper.pending) asker.soon();
						else setTimeout(() => stopSender(noteId), 0);
					}
					if (state === "too-big") keeper.refused();
					if (state === "gone" || state === "signed-out" || state === "too-big")
						setTimeout(() => stopSender(noteId), 0);
					// Refused by the access policy: the connection ends, and the sender waits for a level to go up (an editor
					// that opens the page meanwhile takes over, as ever).
					if (state === "no-access") {
						const stop = senders.get(noteId);
						const cancel = onceAllowedMore(() => sendKept(noteId, options), {
							onReturn: true,
						});
						senders.set(noteId, () => {
							cancel();
							stop?.();
						});
						setTimeout(() => {
							end();
							end = () => {};
						}, 0);
					}
				},
			},
		});
		end = () => {
			asker.stop();
			provider.destroy();
			awareness.destroy();
			doc.destroy();
		};
		provider.connect();
	}, 0);
	senders.set(noteId, () => {
		clearTimeout(start);
		senders.delete(noteId);
		// Nobody asks any more whether the server takes changes.
		setNoChanges(noteId, false);
		end();
	});
}

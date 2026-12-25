import { isBlankPage, NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { yTextToSlateElement } from "@slate-yjs/core";
import * as Y from "yjs";
import type { NotesStore } from "./store.js";
import { canonicalContent, type NoteVersions } from "./versions.js";

// When a version is kept: what is about to be changed is kept BEFORE the change. The sync says what is coming (`before`), and
// reports what was changed (`changed`, before it saves the update). Neither ever throws: keeping a version never stops an
// edit. (A restore is the other way round and is not done here: without its safety copy it does not happen.)

/** A deletion is large when this much visible text goes and it is a quarter of the page ... */
const LARGE_MIN_CHARS = 200;
/** ... or this much in any case, ... */
const LARGE_CHARS = 2000;
/** ... or this many blocks. */
const LARGE_BLOCKS = 10;
/** A page whose JSON is longer than this is copied at most once an hour. */
const BIG_PAGE = 8 * 1024 * 1024;
const HOUR = 3_600_000;
const RETRY_MS = 60_000;

/** The blocks of a page as the editor and the JSON backup read them. */
export const blocksOf = (content: Y.XmlText): unknown[] =>
	yTextToSlateElement(content).children as unknown[];

/** The visible text of blocks, joined without anything between them (so that splitting a block changes nothing). */
function textOf(blocks: unknown[]): string {
	const parts: string[] = [];
	const stack: unknown[] = [...blocks].reverse();
	while (stack.length > 0) {
		const node = stack.pop() as { text?: unknown; children?: unknown };
		if (typeof node?.text === "string") parts.push(node.text);
		else if (Array.isArray(node?.children))
			for (let i = node.children.length - 1; i >= 0; i -= 1)
				stack.push(node.children[i]);
	}
	return parts.join("");
}

/** Whether going from `before` to `after` takes away much of the page. */
export function isLargeDeletion(before: unknown[], after: unknown[]): boolean {
	if (before.length - after.length >= LARGE_BLOCKS) return true;
	const a = textOf(before);
	const b = textOf(after);
	const most = Math.min(a.length, b.length);
	let head = 0;
	while (head < most && a[head] === b[head]) head += 1;
	let tail = 0;
	while (
		tail < most - head &&
		a[a.length - 1 - tail] === b[b.length - 1 - tail]
	)
		tail += 1;
	const removed = a.length - head - tail;
	return (
		removed >= LARGE_CHARS ||
		(removed >= LARGE_MIN_CHARS && removed * 4 >= a.length)
	);
}

/**
 * Whether an update takes away enough of what the document has now to be worth judging. Only what is still there counts: a
 * device that comes back sends its whole history of deletions.
 */
function deletesMuch(doc: Y.Doc, update: Uint8Array): boolean {
	const root = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	let length = 0;
	let blocks = 0;
	for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
		const structs = doc.store.clients.get(client);
		if (!structs) continue;
		const state = Y.getState(doc.store, client);
		for (const range of ranges) {
			if (range.clock >= state) continue;
			const end = range.clock + range.len;
			for (
				let i = Y.findIndexSS(structs, range.clock);
				i < structs.length;
				i += 1
			) {
				const item = structs[i];
				if (!item || item.id.clock >= end) break;
				if (!(item instanceof Y.Item) || item.deleted) continue;
				length +=
					Math.min(end, item.id.clock + item.length) -
					Math.max(range.clock, item.id.clock);
				if (item.parent === root) blocks += 1;
				if (length >= LARGE_MIN_CHARS || blocks >= LARGE_BLOCKS) return true;
			}
		}
	}
	return false;
}

/**
 * Whether an update removes a line that holds something it does not name: what the removing device never saw, which goes
 * with the line although neod had it. No version has that text unless one is kept now.
 *
 * `first`: the exchange of a new connection. What it removes may have been removed long ago, and the device may have seen
 * since what others wrote there (it arrived in a line that was gone for it), so it names that too: every line with
 * something in it counts.
 */
function takesUnseen(doc: Y.Doc, update: Uint8Array, first: boolean): boolean {
	const { ds } = Y.decodeUpdate(update);
	const named = ({ client }: Y.ID, clock: number) =>
		!first &&
		ds.clients
			.get(client)
			?.some((r) => r.clock <= clock && clock < r.clock + r.len);
	const holdsUnseen = (type: Y.AbstractType<unknown>): boolean => {
		for (let item = type._start; item; item = item.right) {
			if (item.deleted || !item.countable) continue;
			// (also its end: typing on at the end makes one item longer)
			const { id, length } = item;
			if (!named(id, id.clock) || !named(id, id.clock + length - 1))
				return true;
			if (
				item.content instanceof Y.ContentType &&
				holdsUnseen(item.content.type)
			)
				return true;
		}
		return false;
	};
	for (const [client, ranges] of ds.clients) {
		const structs = doc.store.clients.get(client);
		if (!structs) continue;
		const state = Y.getState(doc.store, client);
		for (const range of ranges) {
			if (range.clock >= state) continue;
			for (
				let i = Y.findIndexSS(structs, range.clock);
				i < structs.length;
				i += 1
			) {
				const item = structs[i];
				if (!item || item.id.clock >= range.clock + range.len) break;
				if (
					item instanceof Y.Item &&
					!item.deleted &&
					item.content instanceof Y.ContentType &&
					holdsUnseen(item.content.type)
				)
					return true;
			}
		}
	}
	return false;
}

export interface ChangeCause {
	/** `neod`: its own empty reference elements (Memory's pages): nothing is kept and nothing noted. */
	kind: "device" | "ai" | "restore" | "neod";
	/** Who makes the change: `login_device.id` or "assistant". */
	device: string;
	/** The update about to be applied, where there is one (a socket's). */
	update?: Uint8Array;
	/** The update is the answer to the server's state at the start of a connection (or a kept copy), not typing. */
	first?: boolean;
}

export interface PageKeeper {
	before(cause: ChangeCause): void;
	/** `update`: what the document just took. */
	changed(update: Uint8Array): void;
	/** When the page was changed last, and by which device. Throws when it cannot be read. */
	last(): { at: number; device: string };
}

export interface VersionKeeper {
	page(id: string, doc: Y.Doc): PageKeeper;
}

/** What is remembered of a page also while nobody has it open. */
interface PageState {
	lookedAt?: number;
	changedAt?: number;
	device?: string;
	big?: boolean;
}

interface Copy {
	blocks: unknown[];
	json: string;
	at: number;
	device: string;
}

export function createVersionKeeper(deps: {
	versions: NoteVersions;
	store: Pick<NotesStore, "get">;
	onError: (what: string, error: unknown) => void;
}): VersionKeeper {
	const { versions, store, onError } = deps;
	const pages = new Map<string, PageState>();

	return {
		page(id, doc) {
			let state = pages.get(id);
			if (!state) {
				state = {};
				pages.set(id, state);
			}
			const known = state;
			/** The page as it is now, taken and not yet needed (nothing changed it since). */
			let copy: Copy | undefined;
			let cause: ChangeCause = { kind: "device", device: "" };
			let due = false;
			let much = false;
			let unseen = false;
			/** The interval as the last `before` read it: `changed` reads nothing that could fail. */
			let every = RETRY_MS;

			const interval = () =>
				Math.max(
					versions.settings().everyMinutes * 60_000,
					known.big ? HOUR : 0,
				);

			const last = () => {
				if (known.changedAt !== undefined && known.device !== undefined)
					return { at: known.changedAt, device: known.device };
				// The page's own `updatedAt` is moved by a rename too: it only stands in for a page neod has no change of.
				const noted = versions.lastEdit(id);
				return {
					at:
						known.changedAt ??
						noted?.at ??
						store.get(id)?.updatedAt ??
						versions.clock(),
					device: known.device ?? noted?.device ?? "",
				};
			};

			return {
				last,

				before(next) {
					cause = next;
					due = much = unseen = false;
					try {
						// a copy taken before does not have neod's references: the next change takes a new one
						if (next.kind === "neod") copy = undefined;
						if (next.kind === "restore" || next.kind === "neod") return;
						const now = versions.clock();
						every = interval();
						due =
							known.lookedAt === undefined ||
							now < known.lookedAt ||
							now - known.lookedAt >= every;
						much = next.update !== undefined && deletesMuch(doc, next.update);
						unseen =
							next.update !== undefined &&
							takesUnseen(doc, next.update, next.first === true);
						if (copy || !(due || much || unseen || next.kind === "ai")) return;
						const blocks = blocksOf(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText));
						const json = canonicalContent(blocks);
						known.big = json.length > BIG_PAGE;
						copy = { blocks, json, ...last() };
					} catch (error) {
						onError("notes version not taken", error);
					}
				},

				changed(update) {
					if (cause.kind === "neod") {
						cause = { kind: "device", device: "" };
						return;
					}
					const now = versions.clock();
					let failed = false;
					try {
						// An empty page has nothing to lose.
						if (copy && cause.kind !== "restore" && !isBlankPage(copy.blocks)) {
							const reason =
								cause.kind === "ai" &&
								Y.decodeUpdate(update).ds.clients.size > 0
									? "ai"
									: unseen ||
											(much &&
												isLargeDeletion(
													copy.blocks,
													blocksOf(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)),
												))
										? "deletion"
										: due
											? "edit"
											: null;
							if (reason)
								versions.save({
									noteId: id,
									at: copy.at,
									device: copy.device,
									reason,
									json: copy.json,
								});
						}
					} catch (error) {
						failed = true;
						onError("notes version not kept", error);
					}
					// After a failure the next try is a minute away: neither at once (every key) nor a whole interval.
					if (failed) known.lookedAt = now - every + RETRY_MS;
					else if (due) known.lookedAt = now;
					copy = undefined;
					due = much = unseen = false;
					known.changedAt = now;
					known.device = cause.device;
					try {
						versions.setLastEdit(id, { at: now, device: cause.device });
					} catch (error) {
						onError("notes change not noted", error);
					}
				},
			};
		},
	};
}

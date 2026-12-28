// Memory's pages: short text neod writes from the facts, shown in Notes, with the facts behind every paragraph. Shared by the
// server and the app.

import { z } from "zod";
import { currentModelName } from "./assistant.js";
import { ClockTime } from "./backups.js";
import { MemoryId } from "./memory.js";
import { MemoryFact, MemoryFactLevel } from "./memory-facts.js";

/** Characters are code points, as for a fact. */
export const MEMORY_PARAGRAPH_MAX = 600;
export const MEMORY_PAGE_TITLE_MAX = 80;
export const MEMORY_RULES_MAX = 4000;
export const MEMORY_PARAGRAPHS_PER_ANSWER = 12;
export const MEMORY_NEW_PAGES_PER_ANSWER = 3;
export const MEMORY_PARAGRAPH_LINKS = 8;
/** The map draws every item up to so many, then bubbles. */
export const MEMORY_MAP_DOTS = 700;
/** The title of a topic page whose own was taken away by a deletion, until a run names it. */
export const MEMORY_UNTITLED_TOPIC = "Untitled topic";
/**
 * The note of the owner's rules for writing. No page made or renamed by a run is called so. The note itself is found by
 * its id, never by this title.
 */
export const MEMORY_RULES_TITLE = "Rules for writing";
/** The void element of a page's note that stands for one of neod's paragraphs. */
export const MEMORY_PARAGRAPH_ELEMENT = "memory_paragraph";

export const MemoryPageSettings = z.strictObject({
	on: z.boolean().default(false),
	/** When the night's run starts, on the server's clock. */
	at: ClockTime.default("02:00"),
	// "claude-sonnet-5-5" is how the database holds Sonnet (`storedModelName`).
	model: z
		.enum(["claude-sonnet-5-6", "claude-haiku-5-5", "claude-sonnet-5-5"])
		.transform(
			(name) =>
				currentModelName(name) as "claude-sonnet-5-6" | "claude-haiku-5-5",
		)
		.default("claude-sonnet-5-6"),
	/** Dollars a month for pages, apart from every other limit. */
	limitUsd: z.number().min(0).max(1000).default(5),
	/** Also send the owner's own paragraphs, to find where they disagree with a fact. */
	checkMine: z.boolean().default(true),
});
export type MemoryPageSettings = z.infer<typeof MemoryPageSettings>;

const At = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();
const chars = (max: number) =>
	z.string().refine((value) => [...value].length <= max, "Too long");

export const MemoryParagraph = z.strictObject({
	id: MemoryId,
	page: MemoryId,
	project: MemoryId,
	text: chars(MEMORY_PARAGRAPH_MAX).refine((text) => text !== "", "Empty"),
	/** Other Memory pages. There are no other links. */
	links: z.array(MemoryId).max(MEMORY_PARAGRAPH_LINKS),
	/** The weakest of its facts. */
	level: MemoryFactLevel,
	/** One of its facts has been replaced. */
	outdated: z.boolean(),
	facts: z.array(MemoryId).min(1),
	changedAt: At,
});
export type MemoryParagraph = z.infer<typeof MemoryParagraph>;

/**
 * Who wrote a paragraph's text. `run`: the night's run. `assistant`: the owner's Assistant, after the owner confirmed the
 * change on a card (nothing writes this yet).
 */
export const MemoryPageWriter = z.enum(["run", "assistant"]);
export type MemoryPageWriter = z.infer<typeof MemoryPageWriter>;

export const MemoryPageKind = z.enum(["project", "topic"]);
export type MemoryPageKind = z.infer<typeof MemoryPageKind>;

/** The owner's paragraph, known by the hash of its text, disagrees with a fact. */
export const MemoryFlag = z.strictObject({
	id: MemoryId,
	page: MemoryId,
	textHash: z.string(),
	fact: MemoryId,
	foundAt: At,
});
export type MemoryFlag = z.infer<typeof MemoryFlag>;

export const MemoryPage = z.strictObject({
	id: MemoryId,
	noteId: z.string(),
	kind: MemoryPageKind,
	project: MemoryId.nullable(),
	/** The note's title; null: none. */
	title: z.string().nullable(),
	paragraphs: z.array(MemoryParagraph),
	flags: z.array(MemoryFlag),
	/** Taken out by the owner, read from the document. */
	removed: z.array(MemoryId),
	writtenAt: At.nullable(),
	/** Counts up with every change, so that a change can be bound to what was shown. */
	version: Count,
});
export type MemoryPage = z.infer<typeof MemoryPage>;

/** A line of the list of pages. */
export const MemoryPageSummary = z.strictObject({
	id: MemoryId,
	noteId: z.string(),
	kind: MemoryPageKind,
	project: MemoryId.nullable(),
	title: z.string().nullable(),
	paragraphs: Count,
	/** How many facts stand behind its paragraphs. */
	sources: Count,
	/** What there is to look at on it: disagreements and items of the weekly check. */
	open: Count,
	changedAt: At.nullable(),
});
export type MemoryPageSummary = z.infer<typeof MemoryPageSummary>;

/** A page that a page links to, or that links to it. */
export const MemoryPageLink = z.strictObject({
	id: MemoryId,
	noteId: z.string(),
	title: z.string().nullable(),
	/** It links here. */
	incoming: z.boolean(),
});
export type MemoryPageLink = z.infer<typeof MemoryPageLink>;

/** A page as the app shows it, with what is behind it. */
export const MemoryPageView = MemoryPage.extend({
	/** Every fact a paragraph or a disagreement names. */
	sources: z.array(MemoryFact),
	linked: z.array(MemoryPageLink),
});
export type MemoryPageView = z.infer<typeof MemoryPageView>;

/** One wording a paragraph of a page has had. */
export const MemoryPageChange = z.strictObject({
	paragraph: MemoryId,
	n: Count,
	at: At,
	writtenBy: MemoryPageWriter,
	level: MemoryFactLevel,
	text: z.string(),
	/** The wording before this one; null: the paragraph was new. */
	before: z.string().nullable(),
	/** This wording is the one on the page. */
	current: z.boolean(),
	/**
	 * Set on the newest wording of a paragraph that is not on the page. `neod`: a night took it out, and "Go back to this
	 * version" brings it back. `you`: the owner took it off (`removed`, "Show again" brings it back) or made it theirs
	 * (`taken`).
	 */
	gone: z
		.strictObject({
			by: z.enum(["neod", "you"]),
			how: z.enum(["removed", "taken"]),
			at: At,
		})
		.nullable(),
});
export type MemoryPageChange = z.infer<typeof MemoryPageChange>;

/**
 * What there is to look at: the owner's sentence against a newer fact (found by the night's run), and what the weekly
 * check finds by looking, without a model.
 */
export const MemoryCheckKind = z.enum([
	"page-vs-own",
	"facts-disagree",
	"not-confirmed",
	"few-links",
	"source-gone",
	/** A night wanted to take out more than half of a project's paragraphs; it was not done. */
	"drops-held",
]);
export type MemoryCheckKind = z.infer<typeof MemoryCheckKind>;

export const MemoryCheckItem = z.strictObject({
	id: MemoryId,
	kind: MemoryCheckKind,
	foundAt: At,
	/** The page it is about, where there is one. */
	page: z
		.strictObject({
			id: MemoryId,
			noteId: z.string(),
			title: z.string().nullable(),
		})
		.nullable(),
	/** The facts it names, the newer one first. */
	facts: z.array(MemoryFact),
	/** neod's paragraph it is about. */
	paragraph: z.strictObject({ id: MemoryId, text: z.string() }).nullable(),
	/** The owner's paragraph it is about, found in the note by the hash of its text. */
	textHash: z.string().nullable(),
	/** Of `drops-held`: the project, and how many paragraphs stayed. */
	project: MemoryId.optional(),
	count: Count.optional(),
});
export type MemoryCheckItem = z.infer<typeof MemoryCheckItem>;

/** The notes of the Memory section: the folder itself, its two folders and the owner's rules. */
export const MemorySectionIds = z.strictObject({
	root: z.string(),
	projects: z.string(),
	topics: z.string(),
	rules: z.string(),
});
export type MemorySectionIds = z.infer<typeof MemorySectionIds>;

export const MemoryRunState = z.enum([
	"collecting",
	"submitting",
	"waiting",
	"applying",
	"done",
	"failed",
	"stopped",
]);
export type MemoryRunState = z.infer<typeof MemoryRunState>;

export const MemoryRunReason = z.enum([
	"no-key",
	"limit",
	"expired",
	"api",
	"refused",
	"gone",
	/** The run's model has no price here: nothing of it was applied. */
	"model",
]);
export type MemoryRunReason = z.infer<typeof MemoryRunReason>;

export const MemoryRun = z.strictObject({
	id: MemoryId,
	state: MemoryRunState,
	startedAt: At,
	endedAt: At.nullable(),
	pages: Count,
	paragraphs: Count,
	costMicros: Count,
	reason: MemoryRunReason.nullable(),
});
export type MemoryRun = z.infer<typeof MemoryRun>;

/** What "Write now" did. */
export const MemoryRunNow = z.enum([
	"started",
	"busy",
	"off",
	"no-key",
	"limit",
	"nothing",
]);
export type MemoryRunNow = z.infer<typeof MemoryRunNow>;

export const MemoryWritingStatus = z.strictObject({
	/** Notes are on and there is something to send with. */
	available: z.boolean(),
	/** The Assistant has a key. */
	keyed: z.boolean(),
	last: MemoryRun.nullable(),
	/** Counted from Anthropic's own numbers. */
	spentMicros: Count,
	lastMonthMicros: Count,
	limitMicros: Count,
	/** When the month's count starts again. */
	resetsAt: At,
	/**
	 * Set where the key was removed or changed while a request was out: neod could not delete it, and it may still be
	 * stored at Anthropic until then.
	 */
	mayBeStoredUntil: At.nullable(),
});
export type MemoryWritingStatus = z.infer<typeof MemoryWritingStatus>;

/** The name in the secret store of the key a project's paragraphs are sealed with. */
export const memoryPageKeyName = (project: string) => `memory/pages/${project}`;

const WEAKEST_FIRST: MemoryFactLevel[] = ["guess", "seen", "said", "owner"];

/**
 * Enter in a block the owner took over splits it. `from` goes only to a part that holds words then: what is typed into an
 * empty one is the owner's own, and "Delete them too" never takes it. The editor of Memory pages applies this.
 */
export function fromAfterSplit(
	before: string,
	after: string,
): { before: boolean; after: boolean } {
	const holds = (part: string) =>
		part.replace(/\p{Default_Ignorable_Code_Point}/gu, "").trim() !== "";
	return { before: holds(before), after: holds(after) };
}

/**
 * A paragraph is neod's wording, at night or on the owner's click. "You said" stands on one only where the owner confirmed
 * every fact: a sentence they typed and never confirmed counts as seen in a conversation there.
 */
export const paragraphLevel = (level: MemoryFactLevel): MemoryFactLevel =>
	level === "said" ? "seen" : level;

/** The weakest of what a paragraph rests on; without a source it is a guess. */
export function weakestLevel(
	levels: readonly MemoryFactLevel[],
): MemoryFactLevel {
	return (WEAKEST_FIRST.find((level) => levels.includes(level)) ??
		WEAKEST_FIRST[0]) as MemoryFactLevel;
}

// --------------------------------------------------------------------------------------------------------------------- the hash

const primes = (count: number) => {
	const found: number[] = [];
	for (let n = 2; found.length < count; n++)
		if (found.every((p) => n % p !== 0)) found.push(n);
	return found;
};
/** The first 32 bits after the point of a root: where SHA-256 takes its constants from. */
const fraction = (root: number) => ((root % 1) * 2 ** 32) >>> 0;
const START = primes(8).map((p) => fraction(Math.sqrt(p)));
const ROUND = primes(64).map((p) => fraction(Math.cbrt(p)));
const turn = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** SHA-256 in hexadecimal. Here because the browser has none that answers at once. */
function sha256(text: string): string {
	const bytes = new TextEncoder().encode(text);
	const size = (((bytes.length + 8) >> 6) + 1) << 6;
	const data = new DataView(new ArrayBuffer(size));
	bytes.forEach((byte, i) => {
		data.setUint8(i, byte);
	});
	data.setUint8(bytes.length, 0x80);
	data.setBigUint64(size - 8, BigInt(bytes.length) * 8n);
	const hash = [...START];
	const w = new Uint32Array(64);
	for (let block = 0; block < size; block += 64) {
		for (let i = 0; i < 64; i++) {
			if (i < 16) {
				w[i] = data.getUint32(block + i * 4);
				continue;
			}
			const a = w[i - 15] as number;
			const b = w[i - 2] as number;
			w[i] =
				(w[i - 16] as number) +
				(turn(a, 7) ^ turn(a, 18) ^ (a >>> 3)) +
				(w[i - 7] as number) +
				(turn(b, 17) ^ turn(b, 19) ^ (b >>> 10));
		}
		let [a, b, c, d, e, f, g, h] = hash as [
			number,
			number,
			number,
			number,
			number,
			number,
			number,
			number,
		];
		for (let i = 0; i < 64; i++) {
			const one =
				(h +
					(turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) +
					((e & f) ^ (~e & g)) +
					(ROUND[i] as number) +
					(w[i] as number)) >>>
				0;
			const two =
				((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) +
					((a & b) ^ (a & c) ^ (b & c))) >>>
				0;
			h = g;
			g = f;
			f = e;
			e = (d + one) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (one + two) >>> 0;
		}
		[a, b, c, d, e, f, g, h].forEach((value, i) => {
			hash[i] = ((hash[i] as number) + value) >>> 0;
		});
	}
	return hash.map((value) => value.toString(16).padStart(8, "0")).join("");
}

/** What a text is known again by: not by double spaces or by how its letters are composed. */
export function memoryTextHash(text: string): string {
	return sha256(text.normalize("NFC").replace(/\s+/g, " ").trim());
}

import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	randomUUID,
} from "node:crypto";
import {
	MEMORY_PARAGRAPH_LINKS,
	MEMORY_PARAGRAPH_MAX,
	type MemoryFact,
	type MemoryFactLevel,
	type MemoryPageKind,
	type MemoryPageWriter,
	type MemoryParagraph,
	memoryTextHash,
	NeoError,
	paragraphLevel,
	weakestLevel,
} from "@neo/shared";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryFact,
	memoryPage,
	memoryParagraph,
	memoryParagraphFact,
	memoryParagraphOff,
	memoryParagraphOrigin,
	memoryParagraphVersion,
} from "../../db/schema.js";
import { heldBack } from "../facts/permission.js";
import type { Facts } from "../facts/store.js";
import type { ProjectKeys } from "../keys.js";

// The pages and their paragraphs. A paragraph's text and links are sealed with its project's page key; nothing here puts
// either into a log or an error. A paragraph is read only while it is true: every fact it rests on is there, none is wrong
// and none is held back from a model. That is checked when it is read, so no listener has to be in time.
// The notes themselves (their folders, titles and documents) are not written here.

export interface PageRow {
	id: string;
	noteId: string;
	kind: MemoryPageKind;
	/** Set: the page of that project. */
	project: string | null;
	/** The project whose run made a topic page. */
	madeBy: string | null;
	titleHash: string | null;
	/** Counts up with every change. */
	version: number;
	goneAt: number | null;
}

/** Where a new paragraph goes: a page, the project's own page (null), or a topic page still to be made. */
export type PageTarget = string | null | { newPage: string };

interface Written {
	text: string;
	links: string[];
	facts: string[];
	level: MemoryFactLevel;
}

export type PageChange =
	| ({ type: "add"; page: PageTarget; project: string } & Written)
	/** `version`: the one the answer was made for. A paragraph changed since is left as it is. */
	| ({ type: "rewrite"; paragraph: string; version: number } & Written)
	/** Kept, with its versions, and not read any more. */
	| { type: "drop"; paragraph: string; version: number }
	/**
	 * The facts of a hidden paragraph were offered to a run (`mark`: a hash of them). Where each of them stands on a paragraph
	 * that is read by now, the hidden one goes with its versions; else it is one more try that did not do.
	 */
	| { type: "forget"; paragraph: string; mark: string }
	/** The facts of a dropped paragraph were offered again. */
	| { type: "again"; paragraph: string }
	/** `project`: whose run gave the title, and so whose answers say whether it may be sent. */
	| { type: "title"; page: string; project: string; title: string };

/** The changes of paragraphs on pages that exist. Titles and new pages need the notes. */
export type ParagraphChange =
	| ({ type: "add"; page: string; project: string } & Written)
	| Extract<PageChange, { type: "rewrite" | "drop" | "forget" | "again" }>;

export type PageParagraph = MemoryParagraph & {
	/** When its reference was first seen in the page's note. */
	insertedAt: number | null;
	version: number;
};

/** A wording of a paragraph, the current one first. */
export interface ParagraphWording {
	n: number;
	text: string;
	links: string[];
	level: MemoryFactLevel;
	writtenBy: MemoryPageWriter;
	at: number;
}

/** A paragraph that is not read, and what of it may be written again. */
export interface UnshownParagraph {
	id: string;
	page: string;
	/** A run took it out; else a fact of it no longer holds. */
	dropped: boolean;
	/** Its facts that are still true and current and that no paragraph that is read rests on. */
	facts: string[];
	/** How often they were offered and not written, and the hash of the ones offered then. */
	missed: number;
	mark: string | null;
}

/** A paragraph the owner took off its page or made theirs, while what it said still holds. */
export interface TakenOff {
	id: string;
	page: string;
	project: string;
	text: string;
	facts: string[];
	/** The owner's own paragraph made from it is on the page. */
	standing: boolean;
	at: number;
}

/** A paragraph that is not on its page any more, and who saw to that. */
export interface OffPage {
	id: string;
	/** `neod`: a night took it out. */
	by: "neod" | "you";
	/** `taken`: the owner's own paragraph stands in its place. */
	how: "removed" | "taken";
	at: number;
}

export interface Pages {
	/** The row of a page whose note exists. A project has one page: asked again, it is the first. */
	add(input: {
		noteId: string;
		kind: MemoryPageKind;
		project: string | null;
		madeBy: string | null;
		/** The title neod gave the note; only its hash is kept. */
		title?: string;
	}): PageRow;
	page(id: string): PageRow | null;
	/** The page of a project, also a gone one: it is not made again. */
	own(project: string): PageRow | null;
	/** The pages that are not gone. */
	rows(): PageRow[];
	/** What is true now, oldest first. */
	paragraphs(filter: { project?: string; page?: string }): PageParagraph[];
	/** One that is true now. */
	paragraph(id: string): PageParagraph | null;
	/** Told when the text of paragraphs changed: the search index takes them anew. */
	onChange(listener: () => void): void;
	/**
	 * What a page's note shows of the owner's hand, noted for good: a paragraph made theirs (`taken`), or one whose
	 * reference is gone. A reference that is back is an undo, and the note of it goes. Returns the paragraphs that are off
	 * the page by their hand.
	 */
	observe(
		page: string,
		seen: { references: ReadonlySet<string>; taken: ReadonlySet<string> },
	): string[];
	/** "Delete" in the history: off the page by the owner's hand. The page; null: there is no such paragraph. */
	takeOff(paragraph: string): string | null;
	/**
	 * "Show again", the one way back for what the owner took off. The page; null: there is nothing to show. Refused while
	 * their own paragraph made from it stands there.
	 */
	showAgain(paragraph: string): string | null;
	offByOwner(paragraph: string): boolean;
	/** The page a paragraph is on, shown or not; null: there is no such paragraph. */
	pageOf(paragraph: string): string | null;
	/** The pages that hold, or held, a paragraph of the project. */
	pagesWith(project: string): string[];
	/** The project a paragraph came from, also once it is gone; null: neod never had it, or the project is deleted. */
	origin(paragraph: string): string | null;
	/** The facts a paragraph rests on; once it is gone, those of what the owner took off. Empty: not known. */
	restsOn(paragraph: string): string[];
	/** Whether the owner took this fact off the page, and the fact says the same still. */
	blocked(page: string, fact: string): boolean;
	takenOff(filter: { project?: string; page?: string }): TakenOff[];
	offPage(page: string): OffPage[];
	/** Of one project, oldest first: the hidden ones, and the dropped ones whose facts were not offered again. */
	unshown(project: string): UnshownParagraph[];
	/**
	 * All of them or none. Returns the pages whose paragraphs changed. A run leaves what the Assistant wrote unless there is
	 * news about it: a fact of it that is not current any more, or, for a new wording, a fact neod learned since.
	 */
	apply(
		changes: ParagraphChange[],
		run: string | null,
		writer?: MemoryPageWriter,
	): string[];
	/** What the note of a page should hold a reference to: what is true now, in order. */
	wanted(
		page: string,
	): { id: string; project: string; insertedAt: number | null }[];
	/** The paragraphs whose reference stays in a note: every one that is not dropped, also a hidden one. */
	kept(): Set<string>;
	/** The reference was seen in the note. From then on its absence means the owner took it out. */
	markInserted(ids: string[]): void;
	/** Neod took the reference out itself. */
	unmarkInserted(ids: string[]): void;
	/**
	 * The text of paragraphs that rest on a fact that is gone goes too, in every wording: a paragraph with no fact left as
	 * a whole. Returns the pages touched. `ids`: only of these facts.
	 */
	forgetFacts(ids?: string[]): string[];
	/** Every wording of a paragraph, the current one first. Text of the owner's screens only. */
	history(paragraph: string): ParagraphWording[];
	/** An older wording is the current one again, with its facts; returns the page, null where there is none. */
	restoreVersion(paragraph: string, n: number): string | null;
	/** The note of the page was deleted for good: the page is not made again. */
	gone(page: string): void;
	/** Neod gave the page a title, on behalf of `madeBy`. */
	retitle(page: string, title: string, madeBy: string | null): void;
}

export interface PagesDeps {
	db: Db;
	keys: ProjectKeys;
	facts: Pick<Facts, "get">;
	clock: () => number;
	newId?: () => string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

const NONCE = 12;
const TAG = 16;

/** What of a paragraph is sealed. */
interface Content {
	text: string;
	links: string[];
}

function seal(key: Buffer, id: string, content: Content): Buffer {
	const nonce = randomBytes(NONCE);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(id));
	return Buffer.concat([
		nonce,
		cipher.update(JSON.stringify(content), "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}

function unseal(key: Buffer, id: string, sealed: Buffer): Content {
	const decipher = createDecipheriv(
		"aes-256-gcm",
		key,
		sealed.subarray(0, NONCE),
	);
	decipher.setAAD(Buffer.from(id));
	decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
	return JSON.parse(
		Buffer.concat([
			decipher.update(sealed.subarray(NONCE, sealed.length - TAG)),
			decipher.final(),
		]).toString("utf8"),
	);
}

const rowOf = (row: typeof memoryPage.$inferSelect): PageRow => ({
	id: row.id,
	noteId: row.noteId,
	kind: row.kind,
	project: row.projectId,
	madeBy: row.madeBy,
	titleHash: row.titleHash,
	version: row.rev,
	goneAt: row.goneAt,
});

export function createPages(deps: PagesDeps): Pages {
	const { db, keys, facts, clock, log } = deps;
	const newId = deps.newId ?? randomUUID;

	const page = (id: string) => {
		const row = db.select().from(memoryPage).where(eq(memoryPage.id, id)).get();
		return row ? rowOf(row) : null;
	};
	const own = (project: string) => {
		const row = db
			.select()
			.from(memoryPage)
			.where(
				and(eq(memoryPage.kind, "project"), eq(memoryPage.projectId, project)),
			)
			.get();
		return row ? rowOf(row) : null;
	};
	const paragraphRow = (id: string) =>
		db.select().from(memoryParagraph).where(eq(memoryParagraph.id, id)).get();
	const factIds = (paragraph: string, version: number) =>
		db
			.select({ id: memoryParagraphFact.factId })
			.from(memoryParagraphFact)
			.where(
				and(
					eq(memoryParagraphFact.paragraphId, paragraph),
					eq(memoryParagraphFact.version, version),
				),
			)
			.orderBy(asc(memoryParagraphFact.n))
			.all()
			.map((row) => row.id);

	type Row = typeof memoryParagraph.$inferSelect;
	/** Paragraphs read together often rest on the same facts. */
	type Known = Map<string, MemoryFact | undefined>;

	/** The fact, while a paragraph of `project` may rest on it. */
	function holding(id: string, project: string, known: Known) {
		if (!known.has(id)) known.set(id, facts.get(id)?.fact);
		const fact = known.get(id);
		return fact &&
			fact.project === project &&
			fact.state !== "wrong" &&
			!heldBack(fact)
			? fact
			: null;
	}

	/** The facts that stand on a paragraph of the project that is read. */
	const written = (rows: Row[], known: Known) =>
		new Set(
			rows.flatMap((row) =>
				row.droppedAt === null && truth(row, known)
					? factIds(row.id, row.version)
					: [],
			),
		);
	const rowsOf = (project: string) =>
		db
			.select()
			.from(memoryParagraph)
			.where(eq(memoryParagraph.projectId, project))
			.orderBy(asc(memoryParagraph.createdAt), sql`rowid`)
			.all();
	/** Of a paragraph's facts those that are on no page: still true and current. */
	const owed = (row: Row, read: Set<string>, known: Known) =>
		factIds(row.id, row.version).filter(
			(id) =>
				holding(id, row.projectId, known)?.state === "current" && !read.has(id),
		);

	/** The facts of a paragraph, of its current wording or wording `n`; null: it is not true any more. */
	function truth(row: Row, known: Known, n = row.version): MemoryFact[] | null {
		const cited = factIds(row.id, n).flatMap(
			(id) => holding(id, row.projectId, known) ?? [null],
		);
		return cited.length > 0 && cited.every((fact) => fact !== null)
			? (cited as MemoryFact[])
			: null;
	}

	/** What is sealed; null: the key or the bytes do not do. */
	function open(project: string, id: string, sealed: Buffer): Content | null {
		const key = keys.get(project);
		try {
			if (!key) throw new Error("no key");
			return unseal(key, id, sealed);
		} catch {
			log?.("memory: a paragraph cannot be read", { id });
			return null;
		}
	}

	const bump = (pages: Iterable<string>) => {
		for (const id of pages)
			db.update(memoryPage)
				.set({ rev: sql`${memoryPage.rev} + 1` })
				.where(eq(memoryPage.id, id))
				.run();
	};

	/** The current wording goes to the older ones. */
	const keep = (row: Row) =>
		db
			.insert(memoryParagraphVersion)
			.values({
				paragraphId: row.id,
				n: row.version,
				sealed: row.sealed,
				level: row.level,
				writtenBy: row.writtenBy,
				runId: row.runId,
				at: row.changedAt,
			})
			.run();

	/** The weakest of its facts, as a paragraph may say it. */
	const labelled = (cited: MemoryFact[]): MemoryFactLevel =>
		paragraphLevel(weakestLevel(cited.map((fact) => fact.level)));

	/** The paragraph as it may be shown and sent; null: dropped, not true any more, or not readable. */
	function read(row: Row, known: Known): PageParagraph | null {
		if (row.droppedAt !== null) return null;
		const cited = truth(row, known);
		if (!cited) return null;
		const content = open(row.projectId, row.id, row.sealed);
		if (!content) return null;
		return {
			id: row.id,
			page: row.pageId,
			project: row.projectId,
			text: content.text,
			links: content.links,
			level: labelled(cited),
			outdated: cited.some((fact) => fact.state === "replaced"),
			facts: cited.map((fact) => fact.id),
			changedAt: row.changedAt,
			insertedAt: row.insertedAt,
			version: row.version,
		};
	}

	function check(change: Written) {
		const length = [...change.text].length;
		if (
			length === 0 ||
			length > MEMORY_PARAGRAPH_MAX ||
			change.facts.length === 0 ||
			change.links.length > MEMORY_PARAGRAPH_LINKS
		)
			// no word of it in the message
			throw new Error("Not a paragraph");
	}

	const cite = (paragraph: string, version: number, ids: string[]) => {
		ids.forEach((factId, n) => {
			db.insert(memoryParagraphFact)
				.values({ paragraphId: paragraph, version, n: n + 1, factId })
				.run();
		});
	};

	/** Whether a run may take over what the Assistant wrote, after the owner saw it. */
	function news(row: Row, offered: string[]): boolean {
		const cited = factIds(row.id, row.version);
		return (
			cited.some((id) => facts.get(id)?.fact.state !== "current") ||
			offered.some(
				(id) =>
					!cited.includes(id) &&
					(facts.get(id)?.fact.createdAt ?? 0) > row.changedAt,
			)
		);
	}

	/** A fact's words. Its level is no part of it: said again, seen again or confirmed, it is the same fact. */
	const markOf = (factId: string) =>
		// the facts know a text again without regard to capitals, so the mark does too
		memoryTextHash((facts.get(factId)?.fact.text ?? "").toLowerCase());
	const offRows = (filter: {
		page?: string;
		project?: string;
		paragraph?: string;
		fact?: string;
	}) =>
		db
			.select()
			.from(memoryParagraphOff)
			.where(
				and(
					filter.page === undefined
						? undefined
						: eq(memoryParagraphOff.pageId, filter.page),
					filter.project === undefined
						? undefined
						: eq(memoryParagraphOff.projectId, filter.project),
					filter.paragraph === undefined
						? undefined
						: eq(memoryParagraphOff.paragraphId, filter.paragraph),
					filter.fact === undefined
						? undefined
						: eq(memoryParagraphOff.factId, filter.fact),
				),
			)
			.orderBy(asc(memoryParagraphOff.at), sql`rowid`)
			.all();
	const offByOwner = (paragraph: string) => offRows({ paragraph }).length > 0;
	const blocked = (on: string, factId: string) => {
		const found = offRows({ page: on, fact: factId });
		if (found.length === 0) return false;
		const now = markOf(factId);
		return found.some((record) => record.standing || record.mark === now);
	};
	/** Notes that the owner took a paragraph off; a fact noted before keeps the mark it had then. */
	const record = (row: Row) => {
		const at = clock();
		let added = false;
		for (const factId of factIds(row.id, row.version))
			added =
				db
					.insert(memoryParagraphOff)
					.values({
						pageId: row.pageId,
						paragraphId: row.id,
						factId,
						projectId: row.projectId,
						mark: markOf(factId),
						at,
					})
					.onConflictDoNothing()
					.run().changes > 0 || added;
		return added;
	};
	const forgetOff = (paragraph: string) =>
		void db
			.delete(memoryParagraphOff)
			.where(eq(memoryParagraphOff.paragraphId, paragraph))
			.run();

	/** The page it touched; null: what it names is not there any more, or is another project's. */
	function one(
		change: ParagraphChange,
		run: string | null,
		writer: MemoryPageWriter,
	): string | null {
		const at = clock();
		if (change.type === "add") {
			check(change);
			const on = page(change.page);
			if (
				!on ||
				on.goneAt !== null ||
				(on.kind === "project" && on.project !== change.project) ||
				change.facts.some((fact) => blocked(on.id, fact))
			)
				return null;
			const id = newId();
			db.insert(memoryParagraph)
				.values({
					id,
					pageId: on.id,
					projectId: change.project,
					sealed: seal(keys.ensure(change.project), id, {
						text: change.text,
						links: change.links,
					}),
					level: change.level,
					writtenBy: writer,
					runId: run,
					createdAt: at,
					changedAt: at,
				})
				.run();
			db.insert(memoryParagraphOrigin)
				.values({ paragraphId: id, projectId: change.project })
				.run();
			cite(id, 1, change.facts);
			return on.id;
		}
		const row = paragraphRow(change.paragraph);
		if (!row) return null;
		const its = eq(memoryParagraph.id, row.id);
		if (change.type === "forget") {
			const known: Known = new Map();
			// only one that is still hidden; what the owner took off keeps its words for "Show again"
			if (row.droppedAt !== null || truth(row, known) || offByOwner(row.id))
				return null;
			const read = written(rowsOf(row.projectId), known);
			if (owed(row, read, known).length > 0) {
				db.update(memoryParagraph)
					.set({
						missed: row.missedMark === change.mark ? row.missed + 1 : 1,
						missedMark: change.mark,
					})
					.where(its)
					.run();
				return null;
			}
			db.delete(memoryParagraph).where(its).run();
			return row.pageId;
		}
		if (change.type === "again") {
			if (row.droppedAt !== null)
				db.update(memoryParagraph).set({ againAt: at }).where(its).run();
			return null;
		}
		if (
			row.droppedAt !== null ||
			row.version !== change.version ||
			offByOwner(row.id)
		)
			return null;
		if (
			writer === "run" &&
			row.writtenBy === "assistant" &&
			!news(row, change.type === "rewrite" ? change.facts : [])
		)
			return null;
		if (change.type === "drop") {
			// the Assistant takes a paragraph off on the owner's word: that is their hand
			if (writer === "assistant") record(row);
			db.update(memoryParagraph).set({ droppedAt: at }).where(its).run();
			return row.pageId;
		}
		check(change);
		const had = factIds(row.id, row.version);
		if (
			change.facts.some(
				(fact) => !had.includes(fact) && blocked(row.pageId, fact),
			)
		)
			return null;
		keep(row);
		db.update(memoryParagraph)
			.set({
				sealed: seal(keys.ensure(row.projectId), row.id, {
					text: change.text,
					links: change.links,
				}),
				level: change.level,
				writtenBy: writer,
				version: row.version + 1,
				runId: run,
				changedAt: at,
			})
			.where(eq(memoryParagraph.id, row.id))
			.run();
		cite(row.id, row.version + 1, change.facts);
		return row.pageId;
	}

	const listeners: (() => void)[] = [];
	const told = <T>(result: T, pages: readonly unknown[]): T => {
		if (pages.length > 0) for (const listener of listeners) listener();
		return result;
	};

	return {
		onChange(listener) {
			listeners.push(listener);
		},

		paragraph(id) {
			const row = paragraphRow(id);
			return row ? (read(row, new Map()) ?? null) : null;
		},

		add(input) {
			if (input.kind === "project" && input.project !== null) {
				const have = own(input.project);
				if (have) return have;
			}
			const id = newId();
			db.insert(memoryPage)
				.values({
					id,
					noteId: input.noteId,
					kind: input.kind,
					projectId: input.project,
					madeBy: input.madeBy,
					titleHash:
						input.title === undefined ? null : memoryTextHash(input.title),
					createdAt: clock(),
				})
				.run();
			return page(id) as PageRow;
		},

		page,
		own,

		rows: () =>
			db
				.select()
				.from(memoryPage)
				.where(isNull(memoryPage.goneAt))
				.orderBy(asc(memoryPage.createdAt), asc(memoryPage.id))
				.all()
				.map(rowOf),

		paragraphs(filter) {
			const known = new Map<string, MemoryFact | undefined>();
			return db
				.select()
				.from(memoryParagraph)
				.where(
					and(
						filter.project === undefined
							? undefined
							: eq(memoryParagraph.projectId, filter.project),
						filter.page === undefined
							? undefined
							: eq(memoryParagraph.pageId, filter.page),
					),
				)
				.orderBy(asc(memoryParagraph.createdAt), sql`rowid`)
				.all()
				.flatMap((row) => read(row, known) ?? []);
		},

		unshown(project) {
			const known: Known = new Map();
			const rows = rowsOf(project);
			const read = written(rows, known);
			const off = new Set(offRows({ project }).map((r) => r.paragraphId));
			return rows.flatMap((row) => {
				const dropped = row.droppedAt !== null;
				if (off.has(row.id)) return [];
				if (dropped ? row.againAt !== null : truth(row, known)) return [];
				return [
					{
						id: row.id,
						page: row.pageId,
						dropped,
						// one that stands on a paragraph that is read would be written twice
						facts: owed(row, read, known),
						missed: row.missed,
						mark: row.missedMark,
					},
				];
			});
		},

		apply(changes, run, writer = "run") {
			const changed = db.transaction(() => {
				const touched = new Set<string>();
				for (const change of changes) {
					const on = one(change, run, writer);
					if (on) touched.add(on);
				}
				bump(touched);
				return [...touched];
			});
			return told(changed, changed);
		},

		observe(on, seen) {
			return db.transaction(() => {
				const rows = db
					.select()
					.from(memoryParagraph)
					.where(eq(memoryParagraph.pageId, on))
					.all();
				for (const row of rows) {
					if (seen.taken.has(row.id)) record(row);
					// a dropped one's reference was neod's to take out: only `from` speaks there
					else if (row.droppedAt === null) {
						if (seen.references.has(row.id)) forgetOff(row.id);
						else if (row.insertedAt !== null) record(row);
					}
				}
				const found = offRows({ page: on });
				for (const one of found) {
					const standing = seen.taken.has(one.paragraphId);
					if (standing !== one.standing)
						db.update(memoryParagraphOff)
							.set({ standing })
							.where(
								and(
									eq(memoryParagraphOff.pageId, on),
									eq(memoryParagraphOff.paragraphId, one.paragraphId),
								),
							)
							.run();
				}
				return [...new Set(found.map((r) => r.paragraphId))];
			});
		},

		takeOff(paragraph) {
			const taken = db.transaction(() => {
				const row = paragraphRow(paragraph);
				if (!row) return null;
				record(row);
				if (row.droppedAt === null)
					db.update(memoryParagraph)
						.set({ droppedAt: clock() })
						.where(eq(memoryParagraph.id, row.id))
						.run();
				bump([row.pageId]);
				return row.pageId;
			});
			return told(taken, taken === null ? [] : [taken]);
		},

		showAgain(paragraph) {
			const shown = db.transaction(() => {
				const row = paragraphRow(paragraph);
				if (!row) return null;
				const found = offRows({ paragraph });
				if (found.some((r) => r.standing))
					throw new NeoError(
						"INVALID",
						"Your own paragraph made from it is on the page.",
					);
				// what a night took out is brought back from the history
				if (found.length === 0 && row.droppedAt !== null) return null;
				if (!truth(row, new Map())) return null;
				forgetOff(row.id);
				db.update(memoryParagraph)
					.set({ droppedAt: null, againAt: null, insertedAt: null })
					.where(eq(memoryParagraph.id, row.id))
					.run();
				bump([row.pageId]);
				return row.pageId;
			});
			return told(shown, shown === null ? [] : [shown]);
		},

		offByOwner,
		blocked,
		pageOf: (paragraph) => paragraphRow(paragraph)?.pageId ?? null,

		restsOn(paragraph) {
			const row = paragraphRow(paragraph);
			return row
				? factIds(row.id, row.version)
				: offRows({ paragraph }).map((record) => record.factId);
		},
		pagesWith: (project) => [
			...new Set([
				...rowsOf(project).map((row) => row.pageId),
				...offRows({ project }).map((r) => r.pageId),
			]),
		],
		origin: (paragraph) =>
			db
				.select({ project: memoryParagraphOrigin.projectId })
				.from(memoryParagraphOrigin)
				.where(eq(memoryParagraphOrigin.paragraphId, paragraph))
				.get()?.project ?? null,

		takenOff(filter) {
			const known: Known = new Map();
			const found = new Map<string, ReturnType<typeof offRows>>();
			for (const one of offRows(filter))
				found.set(one.paragraphId, [
					...(found.get(one.paragraphId) ?? []),
					one,
				]);
			return [...found].flatMap(([id, records]) => {
				const row = paragraphRow(id);
				const cited = row && truth(row, known);
				const content = cited && open(row.projectId, row.id, row.sealed);
				const first = records[0];
				if (!row || !cited || !content?.text || !first) return [];
				return [
					{
						id,
						page: first.pageId,
						project: row.projectId,
						text: content.text,
						facts: cited.map((fact) => fact.id),
						standing: records.some((r) => r.standing),
						at: first.at,
					},
				];
			});
		},

		offPage(on) {
			const known: Known = new Map();
			const found = offRows({ page: on });
			return db
				.select()
				.from(memoryParagraph)
				.where(eq(memoryParagraph.pageId, on))
				.all()
				.flatMap((row): OffPage[] => {
					const its = found.filter((r) => r.paragraphId === row.id);
					const first = its[0];
					if (!first && row.droppedAt === null) return [];
					if (!truth(row, known)) return [];
					return [
						first
							? {
									id: row.id,
									by: "you",
									how: its.some((r) => r.standing) ? "taken" : "removed",
									at: first.at,
								}
							: {
									id: row.id,
									by: "neod",
									how: "removed",
									at: row.droppedAt as number,
								},
					];
				});
		},

		wanted(on) {
			return this.paragraphs({ page: on }).map((p) => ({
				id: p.id,
				project: p.project,
				insertedAt: p.insertedAt,
			}));
		},

		kept: () =>
			new Set(
				db
					.select({ id: memoryParagraph.id })
					.from(memoryParagraph)
					.where(isNull(memoryParagraph.droppedAt))
					.all()
					.map((row) => row.id),
			),

		markInserted(ids) {
			for (let from = 0; from < ids.length; from += 500)
				db.update(memoryParagraph)
					.set({ insertedAt: clock() })
					.where(
						and(
							inArray(memoryParagraph.id, ids.slice(from, from + 500)),
							isNull(memoryParagraph.insertedAt),
						),
					)
					.run();
		},

		unmarkInserted(ids) {
			for (let from = 0; from < ids.length; from += 500)
				db.update(memoryParagraph)
					.set({ insertedAt: null })
					.where(inArray(memoryParagraph.id, ids.slice(from, from + 500)))
					.run();
		},

		forgetFacts(ids) {
			const forgotten = db.transaction(() => {
				// ids only: what is asked for is every citation of a fact that has no row
				const gone = db
					.select({
						paragraph: memoryParagraphFact.paragraphId,
						version: memoryParagraphFact.version,
						fact: memoryParagraphFact.factId,
					})
					.from(memoryParagraphFact)
					.where(
						sql`not exists (select 1 from ${memoryFact} where ${memoryFact.id} = ${memoryParagraphFact.factId})`,
					)
					.all();
				const asked = ids && new Set(ids);
				const found = new Map<string, Set<number>>();
				for (const { paragraph, version, fact } of gone) {
					if (asked && !asked.has(fact)) continue;
					const versions = found.get(paragraph) ?? new Set();
					found.set(paragraph, versions.add(version));
				}
				const touched = new Set<string>();
				for (const [id, versions] of found) {
					const row = paragraphRow(id);
					if (!row) continue;
					for (const version of versions) {
						if (version === row.version) continue;
						db.delete(memoryParagraphVersion)
							.where(
								and(
									eq(memoryParagraphVersion.paragraphId, id),
									eq(memoryParagraphVersion.n, version),
								),
							)
							.run();
						db.delete(memoryParagraphFact)
							.where(
								and(
									eq(memoryParagraphFact.paragraphId, id),
									eq(memoryParagraphFact.version, version),
								),
							)
							.run();
						touched.add(row.pageId);
					}
					if (!versions.has(row.version)) continue;
					const left = factIds(id, row.version).some(
						(fact) => facts.get(fact) !== null,
					);
					if (!left) {
						db.delete(memoryParagraph).where(eq(memoryParagraph.id, id)).run();
						touched.add(row.pageId);
					} else if (open(row.projectId, id, row.sealed)?.text !== "") {
						// the text goes now; the facts that hold are offered to the next run, which drops the row
						db.update(memoryParagraph)
							.set({
								sealed: seal(keys.ensure(row.projectId), id, {
									text: "",
									links: [],
								}),
								changedAt: clock(),
								// a hash of the facts that were offered may hold one that is gone
								missed: 0,
								missedMark: null,
							})
							.where(eq(memoryParagraph.id, id))
							.run();
						touched.add(row.pageId);
					}
				}
				db.delete(memoryParagraphOff)
					.where(
						and(
							sql`not exists (select 1 from ${memoryFact} where ${memoryFact.id} = ${memoryParagraphOff.factId})`,
							ids && inArray(memoryParagraphOff.factId, ids),
						),
					)
					.run();
				bump(touched);
				return [...touched];
			});
			return told(forgotten, forgotten);
		},

		history(paragraph) {
			const row = paragraphRow(paragraph);
			if (!row) return [];
			const older = db
				.select()
				.from(memoryParagraphVersion)
				.where(eq(memoryParagraphVersion.paragraphId, paragraph))
				.orderBy(desc(memoryParagraphVersion.n))
				.all();
			const now = { ...row, n: row.version, at: row.changedAt };
			return [now, ...older].flatMap((v) => {
				const content = open(row.projectId, row.id, v.sealed);
				return content
					? [
							{
								n: v.n,
								...content,
								// what was noted when it was written, said as a paragraph may
								level: paragraphLevel(v.level),
								writtenBy: v.writtenBy,
								at: v.at,
							},
						]
					: [];
			});
		},

		restoreVersion(paragraph, n) {
			const restored = db.transaction(() => {
				const row = paragraphRow(paragraph);
				// what the owner took off has one way back: "Show again"
				if (row && offByOwner(row.id)) return null;
				// a run took it out: brought back on facts that no longer hold, it would not be shown
				if (row && row.droppedAt !== null && !truth(row, new Map(), n))
					throw new NeoError(
						"CONFLICT",
						"A fact behind this text no longer holds, so it cannot be brought back.",
					);
				if (row && n === row.version && row.droppedAt !== null) {
					// the wording a run took out: it is read again as it was
					db.update(memoryParagraph)
						.set({ droppedAt: null, againAt: null })
						.where(eq(memoryParagraph.id, row.id))
						.run();
					bump([row.pageId]);
					return row.pageId;
				}
				const older = db
					.select()
					.from(memoryParagraphVersion)
					.where(
						and(
							eq(memoryParagraphVersion.paragraphId, paragraph),
							eq(memoryParagraphVersion.n, n),
						),
					)
					.get();
				if (!row || !older) return null;
				keep(row);
				db.update(memoryParagraph)
					.set({
						sealed: older.sealed,
						level: older.level,
						writtenBy: older.writtenBy,
						runId: older.runId,
						version: row.version + 1,
						changedAt: clock(),
						droppedAt: null,
						againAt: null,
					})
					.where(eq(memoryParagraph.id, row.id))
					.run();
				cite(row.id, row.version + 1, factIds(row.id, n));
				bump([row.pageId]);
				return row.pageId;
			});
			return told(restored, restored === null ? [] : [restored]);
		},

		gone(id) {
			db.update(memoryPage)
				.set({ goneAt: clock() })
				.where(and(eq(memoryPage.id, id), isNull(memoryPage.goneAt)))
				.run();
		},

		retitle(id, title, madeBy) {
			db.update(memoryPage)
				.set({
					titleHash: memoryTextHash(title),
					madeBy,
					rev: sql`${memoryPage.rev} + 1`,
				})
				.where(eq(memoryPage.id, id))
				.run();
		},
	};
}

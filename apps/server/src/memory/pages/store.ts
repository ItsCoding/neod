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
	type MemoryParagraph,
	memoryTextHash,
	weakestLevel,
} from "@neo/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryPage,
	memoryParagraph,
	memoryParagraphFact,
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
	| ({ type: "rewrite"; paragraph: string } & Written)
	| { type: "drop"; paragraph: string }
	| { type: "title"; page: string; title: string };

/** The changes of paragraphs on pages that exist. Titles and new pages need the notes. */
export type ParagraphChange =
	| ({ type: "add"; page: string; project: string } & Written)
	| Extract<PageChange, { type: "rewrite" | "drop" }>;

export type PageParagraph = MemoryParagraph & {
	/** When its reference was first seen in the page's note. */
	insertedAt: number | null;
};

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
	/** All of them or none. Returns the pages touched. */
	apply(changes: ParagraphChange[], run: string | null): string[];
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

	/** The paragraph as it may be shown and sent; null: not true any more, or not readable. */
	function read(
		row: typeof memoryParagraph.$inferSelect,
		/** Paragraphs read together often rest on the same facts. */
		known: Map<string, MemoryFact | undefined>,
	): PageParagraph | null {
		const cited = factIds(row.id, row.version);
		const levels: MemoryFactLevel[] = [];
		let outdated = false;
		for (const id of cited) {
			if (!known.has(id)) known.set(id, facts.get(id)?.fact);
			const fact = known.get(id);
			if (
				!fact ||
				fact.project !== row.projectId ||
				fact.state === "wrong" ||
				heldBack(fact)
			)
				return null;
			levels.push(fact.level);
			outdated ||= fact.state === "replaced";
		}
		if (cited.length === 0) return null;
		const key = keys.get(row.projectId);
		let content: Content;
		try {
			if (!key) throw new Error("no key");
			content = unseal(key, row.id, row.sealed);
		} catch {
			log?.("memory: a paragraph cannot be read", { id: row.id });
			return null;
		}
		return {
			id: row.id,
			page: row.pageId,
			project: row.projectId,
			text: content.text,
			links: content.links,
			level: weakestLevel(levels),
			outdated,
			facts: cited,
			changedAt: row.changedAt,
			insertedAt: row.insertedAt,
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

	/** The page it touched; null: what it names is not there any more, or is another project's. */
	function one(change: ParagraphChange, run: string | null): string | null {
		const at = clock();
		if (change.type === "add") {
			check(change);
			const on = page(change.page);
			if (
				!on ||
				on.goneAt !== null ||
				(on.kind === "project" && on.project !== change.project)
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
					runId: run,
					createdAt: at,
					changedAt: at,
				})
				.run();
			cite(id, 1, change.facts);
			return on.id;
		}
		const row = paragraphRow(change.paragraph);
		if (!row) return null;
		if (change.type === "drop") {
			db.delete(memoryParagraph).where(eq(memoryParagraph.id, row.id)).run();
			return row.pageId;
		}
		check(change);
		db.insert(memoryParagraphVersion)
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
		db.update(memoryParagraph)
			.set({
				sealed: seal(keys.ensure(row.projectId), row.id, {
					text: change.text,
					links: change.links,
				}),
				level: change.level,
				writtenBy: "run",
				version: row.version + 1,
				runId: run,
				changedAt: at,
			})
			.where(eq(memoryParagraph.id, row.id))
			.run();
		cite(row.id, row.version + 1, change.facts);
		return row.pageId;
	}

	return {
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

		apply(changes, run) {
			return db.transaction(() => {
				const touched = new Set<string>();
				for (const change of changes) {
					const on = one(change, run);
					if (on) touched.add(on);
				}
				for (const id of touched)
					db.update(memoryPage)
						.set({ rev: sql`${memoryPage.rev} + 1` })
						.where(eq(memoryPage.id, id))
						.run();
				return [...touched];
			});
		},
	};
}

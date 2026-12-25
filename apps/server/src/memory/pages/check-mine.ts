import { randomUUID } from "node:crypto";
import { type MemoryFlag, memoryTextHash } from "@neo/shared";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryFlag } from "../../db/schema.js";
import type { NotesStore } from "../../notes/store.js";
import { heldBack } from "../facts/permission.js";
import type { Facts } from "../facts/store.js";
import { takenIn } from "./doc.js";
import { liveNote, readBlocks } from "./notes-doc.js";
import type { Pages } from "./store.js";

// Where a sentence of the owner's and a newer fact disagree. The night's run asks (with the owner's tick), the answer is
// two numbers, and what is kept is the hash of the sentence and the id of the fact: never a word. A disagreement shows
// only while the sentence still reads so and the fact is still current.

/** Shorter lines say nothing that could be wrong. */
const OWN_MIN = 20;
/** The blocks that are sentences. Code, tables and media are not read, and so never sent. */
const TEXT_BLOCKS = new Set([
	"p",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"blockquote",
]);

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A block's text as the editor's own `Node.string` reads it, so that the browser makes the same hash. */
function textOf(block: Node): string {
	const stack: unknown[] = [block];
	let text = "";
	while (stack.length > 0) {
		const node = stack.pop();
		if (!isNode(node)) continue;
		if (typeof node.text === "string") text += node.text;
		if (Array.isArray(node.children))
			for (let i = node.children.length - 1; i >= 0; i -= 1)
				stack.push(node.children[i]);
	}
	return text;
}

/** `from`: the paragraphs of neod's the block was made from, where the owner took them over. */
export function ownParagraphs(
	doc: unknown[],
): { hash: string; text: string; from: Set<string> }[] {
	return doc.flatMap((block) => {
		if (!isNode(block) || !TEXT_BLOCKS.has(block.type as string)) return [];
		const text = textOf(block);
		return [...text.trim()].length < OWN_MIN
			? []
			: [{ hash: memoryTextHash(text), text, from: takenIn([block]) }];
	});
}

export interface Flags {
	/** The disagreements of a page that are still so. */
	open(page: string): MemoryFlag[];
	/** Those of every page. */
	all(): MemoryFlag[];
	/** One the night found; not kept where it is not so any more, or was found before. */
	add(found: {
		page: string;
		project: string;
		textHash: string;
		fact: string;
	}): void;
	/** "My sentence is right": not asked again for this sentence and fact. False: there is no such one. */
	right(id: string): boolean;
	/** Takes out what is not so any more. */
	tidy(): void;
}

export function createFlags(deps: {
	db: Db;
	clock: () => number;
	facts: Pick<Facts, "get">;
	pages: Pick<Pages, "page">;
	store: Pick<NotesStore, "get" | "loadDoc" | "tree">;
}): Flags {
	const { db, facts, pages, store } = deps;

	/** The hashes of the owner's paragraphs on a page; null: the page cannot be read now (trash). */
	function hashes(page: string): Set<string> | null {
		const row = pages.page(page);
		if (!row || row.goneAt !== null || !liveNote(store, row.noteId))
			return null;
		return new Set(
			ownParagraphs(readBlocks(store, row.noteId)).map((own) => own.hash),
		);
	}

	const current = (fact: string) => {
		const found = facts.get(fact)?.fact;
		return found !== undefined && found.state === "current" && !heldBack(found);
	};

	const shape = (row: typeof memoryFlag.$inferSelect): MemoryFlag => ({
		id: row.id,
		page: row.pageId,
		textHash: row.textHash,
		fact: row.factId,
		foundAt: row.foundAt,
	});

	const unanswered = (page?: string) =>
		db
			.select()
			.from(memoryFlag)
			.where(
				and(
					isNull(memoryFlag.rightAt),
					page === undefined ? undefined : eq(memoryFlag.pageId, page),
				),
			)
			.orderBy(asc(memoryFlag.foundAt), asc(memoryFlag.id))
			.all();

	function so(rows: (typeof memoryFlag.$inferSelect)[]): MemoryFlag[] {
		const read = new Map<string, Set<string> | null>();
		return rows
			.filter((row) => {
				let there = read.get(row.pageId);
				if (there === undefined) {
					there = hashes(row.pageId);
					read.set(row.pageId, there);
				}
				return there?.has(row.textHash) && current(row.factId);
			})
			.map(shape);
	}

	return {
		open: (page) => so(unanswered(page)),
		all: () => so(unanswered()),

		add({ page, project, textHash, fact }) {
			if (!hashes(page)?.has(textHash) || !current(fact)) return;
			db.insert(memoryFlag)
				.values({
					id: randomUUID(),
					pageId: page,
					projectId: project,
					textHash,
					factId: fact,
					foundAt: deps.clock(),
				})
				.onConflictDoNothing()
				.run();
		},

		right: (id) =>
			db
				.update(memoryFlag)
				.set({ rightAt: deps.clock() })
				.where(eq(memoryFlag.id, id))
				.run().changes > 0,

		tidy() {
			const read = new Map<string, Set<string> | null>();
			for (const row of db.select().from(memoryFlag).all()) {
				if (!read.has(row.pageId)) read.set(row.pageId, hashes(row.pageId));
				const there = read.get(row.pageId);
				// the owner's "right" is kept while the fact is there, whatever the page shows just now
				const stale =
					facts.get(row.factId) === null ||
					(row.rightAt === null &&
						((there && !there.has(row.textHash)) || !current(row.factId)));
				if (stale) db.delete(memoryFlag).where(eq(memoryFlag.id, row.id)).run();
			}
		},
	};
}

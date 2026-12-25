import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
	MEMORY_UNTITLED_TOPIC,
	type MemoryPageChoice,
	memoryTextHash,
} from "@neo/shared";
import { and, eq, inArray, lte, or } from "drizzle-orm";
import * as Y from "yjs";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import {
	memoryCheckItem,
	memoryFlag,
	memoryMapPlace,
	memoryPage,
	memoryPageCursor,
	memoryParagraph,
	memoryParagraphOff,
	memoryParagraphOrigin,
	memoryRunRequest,
	memoryRunSource,
	note,
	noteVersion,
	noteVersionRemoved,
	setting,
} from "../../db/schema.js";
import { deleteNoteForever } from "../../notes/delete-note.js";
import type { NotesEvents } from "../../notes/events.js";
import type { NotesFilesService } from "../../notes/status.js";
import type { NotesStore } from "../../notes/store.js";
import { plainTextOf } from "../../notes/sync.js";
import { canonicalContent, createNoteVersions } from "../../notes/versions.js";
import type { Decision, DecisionLog } from "../decisions.js";
import type { ProjectKeys } from "../keys.js";
import type { Curator } from "./curator.js";
import { hasOwnContent, removeTaken, takenIn, withoutTaken } from "./doc.js";
import { loadDoc, readBlocks } from "./notes-doc.js";
import type { PageRow, Pages } from "./store.js";
import { type DocEditor, syncPage } from "./sync.js";

// Deleting a project's pages. The paragraphs go with all their versions, neod's references leave the notes, and nothing of
// the project is applied any more. The owner's words stay: the project's page becomes a note of theirs where it has any
// (unless they chose otherwise), and a topic page stays while anything is on it. What was chosen is noted with the deletion,
// so that it holds after a restart and after a restore; it reaches only what was made before it. Single facts that are
// deleted take their paragraphs with them (`reconcile`).

type PagesDecision = Extract<Decision, { kind: "pages" }>;

export interface PageRemovalSize {
	paragraphs: number;
	pages: number;
	mine: number;
	taken: number;
}

export interface PageRemovalDeps {
	db: Db;
	pages: Pages;
	notes: {
		store: NotesStore;
		events: NotesEvents;
		files?: NotesFilesService;
	};
	editor: DocEditor;
	curator?: Pick<Curator, "without">;
	keys: Pick<ProjectKeys, "remove">;
	decisions: Pick<DecisionLog, "read">;
	clock: () => number;
	/** Run after something went: takes out what else named it (the weekly check's list). */
	tidy?: () => void;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface PageRemoval {
	/** What a deletion of these projects as a whole touches of their pages. */
	size(projects: string[]): PageRemovalSize;
	/** What to note before they are deleted. */
	records(projects: string[], choice: MemoryPageChoice): Decision[];
	/** Takes the pages of projects whose deletion is noted. Again for the same ones does nothing more. */
	remove(projects: string[]): Promise<void>;
	/** Facts went: their text leaves the paragraphs and the notes. */
	reconcile(facts?: string[]): void;
	/** At the start, and after a restore: every noted deletion holds. */
	replay(): Promise<void>;
}

const DONE_KEY = "memory.pages.removed";

/** A project's paragraphs made up to `before`. */
const paragraphsFrom = (db: Db, project: string, before: number) =>
	db
		.select({ id: memoryParagraph.id, page: memoryParagraph.pageId })
		.from(memoryParagraph)
		.where(
			and(
				eq(memoryParagraph.projectId, project),
				lte(memoryParagraph.createdAt, before),
			),
		)
		.all();

/** Every paragraph a project ever had, also those that are gone: a block the owner took over still names one. */
const everFrom = (db: Db, project: string): string[] =>
	db
		.select({ id: memoryParagraphOrigin.paragraphId })
		.from(memoryParagraphOrigin)
		.where(eq(memoryParagraphOrigin.projectId, project))
		.all()
		.map((o) => o.id);

/** What is noted for the pages of projects before they are deleted; read from the tables, so also with Notes off. */
export const pageRecords = (
	db: Db,
	projects: string[],
	choice: MemoryPageChoice,
	at: number,
): Decision[] =>
	projects.map((project) => ({
		kind: "pages" as const,
		project,
		keepMine: choice.keepMine ?? true,
		takenToo: choice.takenToo ?? false,
		// every paragraph it ever had, not only those a page shows as taken now: a kept version or a backup may hold one
		taken: choice.takenToo
			? [
					...new Set([
						...everFrom(db, project),
						...paragraphsFrom(db, project, Number.MAX_SAFE_INTEGER).map(
							(p) => p.id,
						),
					]),
				]
			: [],
		at,
	}));

export function createPageRemoval(deps: PageRemovalDeps): PageRemoval {
	const { db, pages, notes, editor, clock } = deps;
	const { store } = notes;
	const log = (message: string, error: unknown) =>
		deps.log?.(message, {
			code: error instanceof Error ? error.name : "unknown",
		});

	const rows = () => db.select().from(memoryPage).all();
	const exists = (noteId: string) => store.get(noteId) !== undefined;
	const sync = (page: string) => {
		try {
			syncPage({ pages, store, editor }, page);
		} catch (error) {
			log("memory: a page could not be brought in step", error);
		}
	};

	const paragraphsOf = (project: string, before: number) =>
		paragraphsFrom(db, project, before);
	const everOf = (project: string) => everFrom(db, project);

	/** The owner's blocks on Memory's pages that came from these paragraphs. */
	const takenFrom = (ids: ReadonlySet<string>): string[] =>
		ids.size === 0
			? []
			: rows()
					.filter((row) => exists(row.noteId))
					.flatMap((row) =>
						[...takenIn(readBlocks(store, row.noteId))].filter((id) =>
							ids.has(id),
						),
					);

	/** Folds a note's updates, so that what was taken out is not kept in one of them. */
	function fold(noteId: string): void {
		const state = store.loadDoc(noteId);
		const last = state.updates.at(-1)?.seq;
		if (last === undefined) return;
		const doc = loadDoc(store, noteId);
		try {
			store.saveSnapshot(
				noteId,
				Y.encodeStateAsUpdate(doc),
				last,
				plainTextOf(doc),
			);
		} finally {
			doc.destroy();
		}
	}

	/**
	 * The kept versions of a page, written anew: under a new id, so that the copy on the share is written again and the old
	 * one removed. `clean` null: every one of them, for a title that has changed.
	 */
	function rewriteVersions(
		noteId: string,
		taken: ReadonlySet<string>,
		all: boolean,
	): void {
		const versions = createNoteVersions({ db, clock });
		for (const row of db
			.select()
			.from(noteVersion)
			.where(eq(noteVersion.noteId, noteId))
			.all()) {
			let content: unknown[];
			try {
				content = versions.content(row.id);
			} catch (error) {
				log("memory: a page version cannot be read", error);
				continue;
			}
			const cleaned = withoutTaken(content, taken);
			if (!all && cleaned === content) continue;
			const bytes = Buffer.from(canonicalContent(cleaned), "utf8");
			db.transaction(() => {
				db.delete(noteVersion).where(eq(noteVersion.id, row.id)).run();
				db.insert(noteVersionRemoved)
					.values({ id: row.id, removedAt: clock() })
					.onConflictDoNothing()
					.run();
				db.insert(noteVersion)
					.values({
						...row,
						id: randomUUID(),
						sha256: createHash("sha256").update(bytes).digest("hex"),
						content: gzipSync(bytes),
					})
					.run();
			});
		}
	}

	async function forGood(row: PageRow): Promise<void> {
		if (exists(row.noteId)) {
			if (store.get(row.noteId)?.trashedAt === null) {
				const ids = store.trash(row.noteId);
				notes.events.emit({ kind: "trashed", ids });
			}
			const ids = await deleteNoteForever(db, notes, row.noteId);
			notes.events.emit({ kind: "deleted", ids });
		}
		db.delete(memoryPage).where(eq(memoryPage.id, row.id)).run();
		db.delete(memoryMapPlace).where(eq(memoryMapPlace.ref, row.id)).run();
	}

	/** The project's page stays as a note of the owner's, out of Memory. */
	function handOver(row: PageRow): void {
		const node = store.get(row.noteId);
		if (!node) return;
		sync(row.id);
		db.delete(memoryPage).where(eq(memoryPage.id, row.id)).run();
		db.delete(memoryMapPlace).where(eq(memoryMapPlace.ref, row.id)).run();
		// one the owner put in the trash stays there
		if (node.trashedAt !== null) return;
		const top = store.tree().filter((n) => n.parentId === null).length;
		store.move(row.noteId, null, top);
		// a title they gave it is theirs; neod's was the project's name
		if (memoryTextHash(node.title) === row.titleHash)
			store.rename(row.noteId, `Notes on ${node.title}`.slice(0, 200));
		notes.events.emit({ kind: "tree", ids: [row.noteId] });
	}

	/** Whether the note holds words of the owner's: a line of theirs, or a title they gave it. */
	const ownWords = (row: PageRow): boolean => {
		const node = store.get(row.noteId);
		return (
			node !== undefined &&
			(hasOwnContent(readBlocks(store, row.noteId)) ||
				memoryTextHash(node.title) !== row.titleHash)
		);
	};

	/** Whether neod holds anything for a paragraph of the page. */
	const sourced = (page: string): boolean =>
		db
			.select({ id: memoryParagraph.id })
			.from(memoryParagraph)
			.where(eq(memoryParagraph.pageId, page))
			.get() !== undefined;

	/**
	 * A title neod made is drawn from what a page's sources said: it becomes a neutral one, also on a page in the trash. One
	 * the owner gave is theirs. `madeBy`: whose run may name the page from here on.
	 */
	function unname(
		page: PageRow,
		madeBy: string | null,
		taken: ReadonlySet<string>,
	): void {
		const title = store.get(page.noteId)?.title;
		if (title === undefined || memoryTextHash(title) !== page.titleHash) return;
		// written past the store, which renames no page in the trash
		db.update(note)
			.set({ title: MEMORY_UNTITLED_TOPIC, updatedAt: clock() })
			.where(eq(note.id, page.noteId))
			.run();
		notes.events.emit({ kind: "tree", ids: [page.noteId] });
		pages.retitle(page.id, MEMORY_UNTITLED_TOPIC, madeBy);
		rewriteVersions(page.noteId, taken, true);
	}

	/**
	 * A topic page goes once neither neod nor the owner has anything on it. One that only the owner's words or title keep
	 * says no more what neod had on it.
	 */
	async function topicDone(row: PageRow): Promise<boolean> {
		if (sourced(row.id)) return false;
		if (ownWords(row)) {
			unname(row, row.madeBy, new Set());
			return false;
		}
		await forGood(row);
		return true;
	}

	async function removeOne(decision: PagesDecision): Promise<void> {
		const { project, keepMine, takenToo, at } = decision;
		const own = paragraphsOf(project, at);
		const ids = new Set(own.map((p) => p.id));
		const taken = new Set(takenToo ? [...decision.taken, ...ids] : []);
		const pageRows = rows();
		const theirs = pageRows.filter(
			(row) => row.createdAt <= at && row.projectId === project,
		);
		// also every topic page with nothing of neod's left: a restore takes a project's rows out before this runs
		const written = new Set(
			db
				.select({ page: memoryParagraph.pageId })
				.from(memoryParagraph)
				.all()
				.map((p) => p.page),
		);
		const touched = pageRows.filter(
			(row) =>
				row.projectId !== project &&
				(row.madeBy === project ||
					own.some((p) => p.page === row.id) ||
					(row.kind === "topic" && !written.has(row.id))),
		);

		// their taken paragraphs first: once the rows are gone nothing says whose a block was
		if (taken.size > 0)
			for (const row of pageRows) {
				if (!exists(row.noteId)) continue;
				if (
					[...takenIn(readBlocks(store, row.noteId))].some((id) =>
						taken.has(id),
					)
				) {
					editor.edit(row.noteId, (content) => removeTaken(content, taken));
					fold(row.noteId);
				}
				rewriteVersions(row.noteId, taken, false);
			}

		db.transaction(() => {
			if (ids.size > 0) {
				db.delete(memoryParagraph)
					.where(inArray(memoryParagraph.id, [...ids]))
					.run();
				db.delete(memoryCheckItem)
					.where(
						or(
							inArray(memoryCheckItem.ref, [...ids]),
							inArray(memoryCheckItem.ref2, [...ids]),
						),
					)
					.run();
			}
			db.delete(memoryFlag).where(eq(memoryFlag.projectId, project)).run();
			db.delete(memoryParagraphOff)
				.where(eq(memoryParagraphOff.projectId, project))
				.run();
			db.delete(memoryCheckItem)
				.where(
					and(
						eq(memoryCheckItem.kind, "drops-held"),
						eq(memoryCheckItem.ref, project),
					),
				)
				.run();
			db.delete(memoryPageCursor)
				.where(eq(memoryPageCursor.projectId, project))
				.run();
			db.delete(memoryMapPlace)
				.where(eq(memoryMapPlace.projectId, project))
				.run();
			// a request keeps only its random id and its cost: a batch that is out is still to be found by it
			const requests = db
				.select({ id: memoryRunRequest.customId })
				.from(memoryRunRequest)
				.where(eq(memoryRunRequest.projectId, project))
				.all()
				.map((r) => r.id);
			if (requests.length > 0) {
				db.delete(memoryRunSource)
					.where(inArray(memoryRunSource.customId, requests))
					.run();
				db.update(memoryRunRequest)
					.set({
						projectId: null,
						pageId: null,
						cursorAt: null,
						cursorFact: null,
					})
					.where(inArray(memoryRunRequest.customId, requests))
					.run();
			}
		});

		for (const row of theirs) {
			const page = pages.page(row.id);
			if (!page) continue;
			if (keepMine && ownWords(page)) handOver(page);
			else await forGood(page);
		}
		for (const row of touched) {
			const page = pages.page(row.id);
			if (!page) continue;
			sync(page.id);
			if (exists(page.noteId)) fold(page.noteId);
			if (await topicDone(page)) continue;
			// a title can say what the project is about, also beside what other projects wrote there
			const left = pages.page(page.id);
			if (left && left.madeBy === project) unname(left, null, taken);
		}
		// with no paragraph of it left the key opens nothing: a later one makes a new key
		if (paragraphsOf(project, Number.MAX_SAFE_INTEGER).length === 0)
			deps.keys.remove(project);
		db.$client.pragma("wal_checkpoint(TRUNCATE)");
	}

	/** The latest choice for each project, and how many were noted for it. */
	function noted(): Map<string, { last: PagesDecision; count: number }> {
		const found = new Map<string, { last: PagesDecision; count: number }>();
		for (const d of deps.decisions.read().decisions)
			if (d.kind === "pages")
				found.set(d.project, {
					last: d,
					count: (found.get(d.project)?.count ?? 0) + 1,
				});
		return found;
	}

	/**
	 * How many of the noted choices were carried out, by project. In the database, not beside the list: a restored database
	 * knows of fewer, and the deletion is carried out there again.
	 */
	const Done = z.record(z.string(), z.number());
	const done = (): Record<string, number> => {
		const read = Done.safeParse(
			db.select().from(setting).where(eq(setting.key, DONE_KEY)).get()?.value,
		);
		return read.success ? read.data : {};
	};

	/** Once per noted choice: what a project collects after it is not the deletion's. */
	async function carryOut(
		decision: PagesDecision,
		count: number,
	): Promise<void> {
		if ((done()[decision.project] ?? 0) >= count) return;
		await removeOne(decision);
		const value = { ...done(), [decision.project]: count };
		db.insert(setting)
			.values({ key: DONE_KEY, value, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: clock() },
			})
			.run();
	}

	/** Failing does not stop the deletion of the rest: it is tried again. */
	async function attempt(
		decision: PagesDecision,
		count: number,
	): Promise<void> {
		try {
			await carryOut(decision, count);
		} catch (error) {
			log("memory: the pages of a deletion are still to go", error);
		}
	}

	/** What else named what is gone now. */
	const tidy = () => {
		try {
			deps.tidy?.();
		} catch (error) {
			log("memory: the check's list could not be tidied", error);
		}
	};

	function reconcile(facts?: string[]): void {
		try {
			for (const page of pages.forgetFacts(facts)) {
				sync(page);
				const row = pages.page(page);
				if (row && exists(row.noteId)) fold(row.noteId);
				if (row?.kind === "topic")
					void topicDone(row).catch((error) =>
						log("memory: an empty page could not be deleted", error),
					);
			}
			tidy();
			db.$client.pragma("wal_checkpoint(TRUNCATE)");
		} catch (error) {
			log("memory: a deleted fact could not be taken off the pages", error);
		}
	}

	/** One deletion at a time: a note goes in several steps. */
	let tail: Promise<unknown> = Promise.resolve();
	const alone = (task: () => Promise<void>): Promise<void> => {
		const run = tail.then(task);
		tail = run.catch(() => {});
		return run;
	};

	return {
		size(projects) {
			const size = { paragraphs: 0, pages: 0, mine: 0, taken: 0 };
			const ids = new Set<string>();
			const onPages = new Set<string>();
			for (const project of projects)
				for (const p of paragraphsOf(project, Number.MAX_SAFE_INTEGER)) {
					ids.add(p.id);
					onPages.add(p.page);
				}
			for (const row of rows()) {
				const theirs =
					row.projectId !== null && projects.includes(row.projectId);
				if (!theirs && !onPages.has(row.id)) continue;
				size.pages += 1;
				const page = theirs ? pages.page(row.id) : null;
				if (page && ownWords(page)) size.mine += 1;
			}
			size.paragraphs = ids.size;
			size.taken = takenFrom(
				new Set([...ids, ...projects.flatMap(everOf)]),
			).length;
			return size;
		},

		records: (projects, choice) => pageRecords(db, projects, choice, clock()),

		async remove(projects) {
			if (projects.length === 0) return;
			await deps.curator?.without(projects);
			await alone(async () => {
				const choices = noted();
				for (const project of projects) {
					const choice = choices.get(project);
					if (choice) await attempt(choice.last, choice.count);
					// deleted with no choice noted: the owner's words stay
					else
						try {
							await removeOne({
								kind: "pages",
								project,
								keepMine: true,
								takenToo: false,
								taken: [],
								at: clock(),
							});
						} catch (error) {
							log("memory: the pages of a deletion are still to go", error);
						}
				}
				// told again after the project's end: what named its facts goes then
				tidy();
			});
		},

		reconcile,

		replay: () =>
			alone(async () => {
				for (const { last, count } of noted().values())
					await attempt(last, count);
			}),
	};
}

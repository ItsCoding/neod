import {
	MEMORY_PAGE_TITLE_MAX,
	MEMORY_RULES_MAX,
	MEMORY_RULES_TITLE,
	MEMORY_UNTITLED_TOPIC,
	type MemoryFlag,
	type MemoryPage,
	type MemoryPageSummary,
	type MemoryPageWriter,
	memoryTextHash,
	type NoteKind,
	NoteTitle,
} from "@neo/shared";
import { and, asc, eq, isNull } from "drizzle-orm";
import { textOfSlate } from "../../assistant/tools/notes-text.js";
import type { Db } from "../../db/open.js";
import {
	memoryCheckItem,
	memoryFlag,
	memoryProject,
	setting,
} from "../../db/schema.js";
import type { NotesService } from "../../notes/events.js";
import { liveNote, readBlocks } from "./notes-doc.js";
import { readSectionIds, SECTION_KEY, type SectionIds } from "./reserved.js";
import type {
	PageChange,
	PageParagraph,
	PageRow,
	Pages,
	ParagraphChange,
} from "./store.js";
import { ownerTook } from "./sync.js";

// The Memory section of Notes: its folders, the owner's rules and the notes of the pages. This is what of page writing
// touches the tree; the documents are in `sync.ts`. A note is known by its id: the owner may rename and move a page (the
// folders and the rules stay, `routers/notes-reserved.ts`). A page in the trash is not written, one deleted for good is not
// made again, and a title the owner changed is never changed.

export type SectionNotes = Pick<NotesService, "store" | "events">;

export type EnsureInput =
	| { kind: "project"; project: string }
	| { kind: "topic"; title: string; madeBy: string };

export interface Section {
	ids(): SectionIds | null;
	/** Makes what of the section is missing. Null: the owner has it in the trash, and nothing is made. */
	ensure(): SectionIds | null;
	/** The text of the owner's "Rules for writing"; "" where there is none. */
	rules(): string;
	/** The note of a page, while it may be written. */
	note(noteId: string): { title: string } | null;
	/**
	 * The topic page a title means: one that has it now, else one neod gave it (the owner renamed that one). Pages in the
	 * trash do not count. What a write goes to and what a card names are both this one.
	 */
	match(title: string): { row: PageRow; title: string } | null;
	/** Tells the tree of notes made inside a transaction of the caller's, once that is through. */
	told(): void;
	/** The page to write on, made if need be; null: it is in the trash, or deleted for good. */
	page(input: EnsureInput): PageRow | null;
	/** What an accepted answer changes, all of it or none. Returns the pages whose paragraphs changed. */
	apply(
		changes: PageChange[],
		run: string | null,
		writer?: MemoryPageWriter,
	): string[];
	read(id: string): MemoryPage | null;
	/** What neod's pages hold: not what the owner took off or over, as the notes show it now. */
	shown(filter?: { page?: string }): PageParagraph[];
	list(filter: { project?: string }): MemoryPageSummary[];
}

export function createSection(deps: {
	db: Db;
	notes: SectionNotes;
	pages: Pages;
	/** The disagreements of a page that are still so (`check-mine.ts`); else every one not answered. */
	flagged?: (page: string) => MemoryFlag[];
}): Section {
	const { db, pages } = deps;
	const { store, events } = deps.notes;

	/** Notes made or renamed here, told once the database holds them. */
	let changed: string[] = [];
	const told = () => {
		if (db.$client.inTransaction || changed.length === 0) return;
		const ids = changed;
		changed = [];
		events.emit({ kind: "tree", ids });
	};
	const together = <T>(task: () => T): T => {
		if (db.$client.inTransaction) return task();
		changed = [];
		const result = db.transaction(task);
		told();
		return result;
	};

	const make = (parentId: string | null, kind: NoteKind, title: string) => {
		const { id } = store.create({ parentId, kind, title });
		changed.push(id);
		return id;
	};

	const note = (noteId: string) => liveNote(store, noteId);

	function ensure(): SectionIds | null {
		return together(() => {
			const had = readSectionIds(db);
			const there = (id: string | undefined): id is string =>
				id !== undefined && store.get(id) !== undefined;
			const root = there(had?.root) ? had.root : make(null, "folder", "Memory");
			if (!note(root)) return null;
			const inside = (id: string | undefined, kind: NoteKind, title: string) =>
				there(id) ? id : make(root, kind, title);
			const ids: SectionIds = {
				root,
				projects: inside(had?.projects, "folder", "Projects"),
				topics: inside(had?.topics, "folder", "Topics"),
				rules: inside(had?.rules, "page", MEMORY_RULES_TITLE),
			};
			const value = { v: 1, ...ids };
			const updatedAt = Date.now();
			db.insert(setting)
				.values({ key: SECTION_KEY, value, updatedAt })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value, updatedAt },
				})
				.run();
			return ids;
		});
	}

	/** A title a note takes: one plain line. */
	const titled = (title: string, instead: string) => {
		const cut = [...title].slice(0, MEMORY_PAGE_TITLE_MAX).join("");
		const read = NoteTitle.safeParse(cut);
		return read.success ? read.data : instead;
	};

	/** The row, if its note may be written; a note that is gone is noted so. */
	function writable(row: PageRow): PageRow | null {
		if (row.goneAt !== null) return null;
		if (!store.get(row.noteId)) {
			pages.gone(row.id);
			return null;
		}
		return note(row.noteId) ? row : null;
	}

	function page(input: EnsureInput): PageRow | null {
		return together(() => {
			if (input.kind === "project") {
				const have = pages.own(input.project);
				if (have) return writable(have);
				const project = db
					.select({ name: memoryProject.name })
					.from(memoryProject)
					.where(eq(memoryProject.id, input.project))
					.get();
				const folder = project && ensure()?.projects;
				if (!folder || !note(folder)) return null;
				const title = titled(project.name, "Project");
				return pages.add({
					noteId: make(folder, "page", title),
					kind: "project",
					project: input.project,
					madeBy: null,
					title,
				});
			}
			const title = titled(input.title, MEMORY_UNTITLED_TOPIC);
			const found = match(title);
			if (found) return found.row;
			const folder = ensure()?.topics;
			if (!folder || !note(folder)) return null;
			return pages.add({
				noteId: make(folder, "page", title),
				kind: "topic",
				project: null,
				madeBy: input.madeBy,
				title,
			});
		});
	}

	function match(asked: string): { row: PageRow; title: string } | null {
		const title = titled(asked, MEMORY_UNTITLED_TOPIC);
		if (title === MEMORY_UNTITLED_TOPIC) return null;
		const topics = pages.rows().flatMap((row) => {
			const now = row.kind === "topic" ? note(row.noteId) : null;
			return now ? [{ row, title: now.title }] : [];
		});
		// a title that stayed home is not known to the model: the page it names is found by the hash
		const hash = memoryTextHash(title);
		return (
			topics.find((t) => t.title.toLowerCase() === title.toLowerCase()) ??
			topics.find((t) => t.row.titleHash === hash) ??
			null
		);
	}

	/** Only a topic page's, and only one that is still neod's. */
	function rename(change: Extract<PageChange, { type: "title" }>) {
		const row = pages.page(change.page);
		if (row?.kind !== "topic" || !writable(row)) return;
		const now = note(row.noteId);
		if (!now || memoryTextHash(now.title) !== row.titleHash) return;
		const title = titled(change.title, "");
		if (title === "" || title === now.title) return;
		store.rename(row.noteId, title);
		changed.push(row.noteId);
		pages.retitle(row.id, title, change.project);
	}

	const unanswered = (id: string): MemoryFlag[] =>
		db
			.select({
				id: memoryFlag.id,
				page: memoryFlag.pageId,
				textHash: memoryFlag.textHash,
				fact: memoryFlag.factId,
				foundAt: memoryFlag.foundAt,
			})
			.from(memoryFlag)
			.where(and(eq(memoryFlag.pageId, id), isNull(memoryFlag.rightAt)))
			.orderBy(asc(memoryFlag.foundAt), asc(memoryFlag.id))
			.all();
	const flagsOf = deps.flagged ?? unanswered;

	function shown(filter: { page?: string } = {}): PageParagraph[] {
		const on = filter.page ? [filter.page] : pages.rows().map((row) => row.id);
		ownerTook({ pages, store }, on);
		return pages.paragraphs(filter).filter((p) => !pages.offByOwner(p.id));
	}

	return {
		ids: () => readSectionIds(db),
		ensure,

		rules() {
			const id = readSectionIds(db)?.rules;
			if (!id || !note(id)) return "";
			return textOfSlate(readBlocks(store, id), MEMORY_RULES_MAX).text;
		},

		note,
		page,
		match,
		told,

		apply(changes, run, writer) {
			return together(() => {
				const paragraphs: ParagraphChange[] = [];
				for (const change of changes) {
					if (change.type === "title") rename(change);
					else if (change.type !== "add") paragraphs.push(change);
					else {
						const target = change.page;
						let row: PageRow | null;
						if (target === null)
							row = page({ kind: "project", project: change.project });
						else if (typeof target === "string") {
							const found = pages.page(target);
							row = found && writable(found);
						} else
							row = page({
								kind: "topic",
								title: target.newPage,
								madeBy: change.project,
							});
						if (row) paragraphs.push({ ...change, page: row.id });
					}
				}
				return pages.apply(paragraphs, run, writer);
			});
		},

		read(id) {
			const row = pages.page(id);
			if (!row || row.goneAt !== null) return null;
			const node = store.get(row.noteId);
			if (!node) return null;
			const paragraphs = pages.paragraphs({ page: id });
			ownerTook({ pages, store }, [id]);
			return {
				id,
				noteId: row.noteId,
				kind: row.kind,
				project: row.project,
				title: node.title,
				paragraphs: paragraphs.map(
					({ insertedAt: _, version: __, ...paragraph }) => paragraph,
				),
				flags: flagsOf(id),
				removed: pages
					.takenOff({ page: id })
					.flatMap((off) => (off.standing ? [] : [off.id])),
				writtenAt: paragraphs.length
					? Math.max(...paragraphs.map((p) => p.changedAt))
					: null,
				version: row.version,
			};
		},

		shown,

		list(filter) {
			const found = shown();
			const items = db
				.select({ ref: memoryCheckItem.ref })
				.from(memoryCheckItem)
				.where(isNull(memoryCheckItem.dismissedAt))
				.all();
			const listed = pages.rows().flatMap((row) => {
				const now = note(row.noteId);
				const its = found.filter((p) => p.page === row.id);
				if (
					!now ||
					(filter.project !== undefined &&
						row.project !== filter.project &&
						!its.some((p) => p.project === filter.project))
				)
					return [];
				return [
					{
						id: row.id,
						noteId: row.noteId,
						kind: row.kind,
						project: row.project,
						title: now.title,
						paragraphs: its.length,
						sources: new Set(its.flatMap((p) => p.facts)).size,
						open:
							flagsOf(row.id).length +
							items.filter(
								(i) => i.ref === row.id || its.some((p) => p.id === i.ref),
							).length,
						changedAt: its.length
							? Math.max(...its.map((p) => p.changedAt))
							: null,
					},
				];
			});
			return listed.sort((a, b) => a.title.localeCompare(b.title));
		},
	};
}

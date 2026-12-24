import { NeoError } from "@neo/shared";
import { eq, inArray, max } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	noteEntry,
	noteFile,
	noteSnapshot,
	noteUpdate,
	noteVersion,
} from "../db/schema.js";
import { attachmentIdsOf } from "./backup-format.js";
import { createNoteContentSource } from "./readers.js";
import type { NotesStore } from "./store.js";

// A picture or file can be used by more than the page it was uploaded into (copy and paste). Before "delete forever" removes
// the files of a note, every file that something that stays still uses is given to that page: a page (also one in the trash),
// a database whose entry names it (also a deleted entry, also in a column deleted since) or a version of a page. A page or
// entry that cannot be checked stops the delete: the note stays in the trash.

/** The files the values of an entry name: in a file column, or by their address in a text or link. */
function fileIdsOf(values: unknown): string[] {
	const found = attachmentIdsOf(values);
	const walk = (value: unknown, depth: number) => {
		if (depth > 16 || value === null || typeof value !== "object") return;
		const { fileId } = value as { fileId?: unknown };
		if (typeof fileId === "string") found.push(fileId);
		for (const item of Object.values(value)) walk(item, depth + 1);
	};
	walk(values, 0);
	return found;
}

/** The number of the last change of every document: it only grows, also over a compaction. */
function lastSeqs(db: Db): Map<string, number> {
	const seqs = new Map(
		db
			.select({ id: noteSnapshot.noteId, seq: noteSnapshot.upToSeq })
			.from(noteSnapshot)
			.all()
			.map((row) => [row.id, row.seq]),
	);
	for (const row of db
		.select({ id: noteUpdate.noteId, seq: max(noteUpdate.seq) })
		.from(noteUpdate)
		.groupBy(noteUpdate.noteId)
		.all())
		seqs.set(row.id, Math.max(row.seq ?? 0, seqs.get(row.id) ?? 0));
	return seqs;
}

/**
 * `going`: the notes about to be deleted. `busy`: every note being deleted right now (also `going`): a file that only those
 * of others use is left to a later try (CONFLICT).
 */
export async function keepSharedFiles(
	deps: { db: Db; store: Pick<NotesStore, "tree" | "get" | "loadDoc"> },
	going: ReadonlySet<string>,
	busy: ReadonlySet<string>,
): Promise<void> {
	const { db, store } = deps;
	const ids = [...going];
	const files: string[] = [];
	for (let i = 0; i < ids.length; i += 400)
		for (const row of db
			.select({ id: noteFile.id })
			.from(noteFile)
			.where(inArray(noteFile.noteId, ids.slice(i, i + 400)))
			.all())
			files.push(row.id);
	if (files.length === 0) return;
	const wanted = new Set(files);
	/** Who uses each file, the best one to give it to first: pages, then trashed pages, databases, then versions. */
	const users = new Map<string, string[]>();
	const uses = (noteId: string, found: readonly string[]) => {
		for (const id of found) {
			if (!wanted.has(id)) continue;
			const list = users.get(id);
			if (list) list.push(noteId);
			else users.set(id, [noteId]);
		}
	};
	const content = createNoteContentSource(store);
	const others = () =>
		store
			.tree()
			.filter((node) => node.kind === "page" && !going.has(node.id))
			.sort(
				(a, b) => Number(a.trashedAt !== null) - Number(b.trashedAt !== null),
			);
	/** What each page looked at uses, and how far its document was then. */
	const seen = new Map<string, { seq: number; files: string[] }>();
	const look = async (id: string, seq: number) => {
		seen.set(id, {
			seq,
			files: attachmentIdsOf(await content.slateJson(id)),
		});
	};
	// Reading a page takes a while: the server does other things in between, and a page may change meanwhile.
	for (const page of others()) {
		await look(page.id, lastSeqs(db).get(page.id) ?? 0);
		await new Promise((resolve) => setImmediate(resolve));
	}
	// What changed meanwhile is looked at again, and from here to the moves nothing else runs.
	const seqs = lastSeqs(db);
	for (const page of others()) {
		const seq = seqs.get(page.id) ?? 0;
		if (seen.get(page.id)?.seq !== seq) await look(page.id, seq);
		uses(page.id, seen.get(page.id)?.files ?? []);
	}
	for (const row of db
		.select({ databaseId: noteEntry.databaseId, data: noteEntry.data })
		.from(noteEntry)
		.all())
		if (!going.has(row.databaseId)) uses(row.databaseId, fileIdsOf(row.data));
	for (const row of db
		.select({ noteId: noteVersion.noteId, fileIds: noteVersion.fileIds })
		.from(noteVersion)
		.all())
		if (!going.has(row.noteId)) uses(row.noteId, row.fileIds);

	const moves: [string, string][] = [];
	for (const [fileId, pageIds] of users) {
		const keeper = pageIds.find((id) => !busy.has(id));
		if (keeper === undefined)
			throw new NeoError(
				"CONFLICT",
				"A note that shares a file with this one is being deleted; try again in a moment",
			);
		moves.push([fileId, keeper]);
	}
	db.transaction((tx) => {
		for (const [fileId, noteId] of moves)
			tx.update(noteFile).set({ noteId }).where(eq(noteFile.id, fileId)).run();
	});
}

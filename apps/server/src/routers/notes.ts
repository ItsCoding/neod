import {
	NeoError,
	NoteCreateInput,
	NoteIdInput,
	NoteMoveInput,
	NoteNode,
	NoteRenameInput,
	NoteSearchInput,
	NoteSetTagsInput,
	NoteSetWidthInput,
	NotesChooseShareInput,
	NotesShares,
	NotesStatus,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { AttachmentFailure } from "../notes/attachments.js";
import type { NotesChange } from "../notes/events.js";
import {
	chooseNotesShare,
	listNotesShares,
	readNotesStorageSettings,
	storeNotesShare,
} from "../notes/storage.js";
import { keepSharedFiles } from "../notes/version-files.js";
import { authedProcedure, router } from "../trpc.js";
import { notesVersionsRouter } from "./notes-versions.js";
import { Ok } from "./stub.js";

/** The Notes service of this request; with the feature off the whole router does not exist as far as the caller can tell. */
function notesOf(ctx: Context) {
	const notes = ctx.services.notes;
	if (!ctx.deps.config.features.includes("notes") || !notes) {
		throw new NeoError("NOT_FOUND", "Not found");
	}
	return notes;
}

/** `notes.<action>` with the id of the note; titles, tags and text never go into the audit. */
const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: `notes.${action}`,
		target,
		ip: ctx.ip,
	});

/** The note and everything below it: a title or a place changes the path of all of it in the JSON backup. */
function withDescendants(
	tree: readonly { id: string; parentId: string | null }[],
	id: string,
): string[] {
	const out = [id];
	for (let i = 0; i < out.length; i += 1) {
		for (const node of tree) {
			if (node.parentId === out[i]) out.push(node.id);
		}
	}
	return out;
}

/**
 * Notes being deleted for good right now, per store. A delete first removes the attachments (which waits for the storage) and
 * only then the rows; a restore in between would bring back a note whose files are gone, so while a note is in here neither it,
 * nor anything below it, nor an ancestor that would bring it back can be restored or deleted again.
 */
const deleting = new WeakMap<object, Set<string>>();
const deletingOf = (store: object): Set<string> => {
	const known = deleting.get(store);
	if (known) return known;
	const set = new Set<string>();
	deleting.set(store, set);
	return set;
};

/** Runs the change, audits it, then tells whoever listens. */
function done(
	ctx: Context,
	action: string,
	id: string,
	change: NotesChange,
): void {
	audit(ctx, action, id);
	notesOf(ctx).events.emit(change);
}

/**
 * The tree, tags and search of the Notes app (docs/superpowers/specs/2026-11-07-notes-app-design.md). The text of a page is
 * not here: it travels over `/ws/notes/:id`. Ordinary edits do not need a signed-in session.
 */
export const notesRouter = router({
	versions: notesVersionsRouter(notesOf),

	tree: authedProcedure
		.output(z.array(NoteNode))
		.query(({ ctx }) => notesOf(ctx).store.tree()),

	create: authedProcedure
		.input(NoteCreateInput)
		.output(NoteNode)
		.mutation(({ ctx, input }) => {
			const node = notesOf(ctx).store.create(input);
			done(ctx, "create", node.id, { kind: "tree", ids: [node.id] });
			return node;
		}),

	rename: authedProcedure
		.input(NoteRenameInput)
		.output(NoteNode)
		.mutation(({ ctx, input }) => {
			const { store } = notesOf(ctx);
			const node = store.rename(input.id, input.title);
			done(ctx, "rename", node.id, {
				kind: "tree",
				ids: withDescendants(store.tree(), node.id),
			});
			return node;
		}),

	/** How the page is shown. No event: its text, place and date are the same, so the backup has nothing to do. */
	setWidth: authedProcedure
		.input(NoteSetWidthInput)
		.output(NoteNode)
		.mutation(({ ctx, input }) => {
			const node = notesOf(ctx).store.setWidth(input.id, input.fullWidth);
			audit(ctx, "width", node.id);
			return node;
		}),

	move: authedProcedure
		.input(NoteMoveInput)
		.output(NoteNode)
		.mutation(({ ctx, input }) => {
			const { store } = notesOf(ctx);
			const node = store.move(input.id, input.parentId, input.index);
			done(ctx, "move", node.id, {
				kind: "tree",
				ids: withDescendants(store.tree(), node.id),
			});
			return node;
		}),

	trash: authedProcedure
		.input(NoteIdInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const ids = notesOf(ctx).store.trash(input.id);
			done(ctx, "trash", input.id, { kind: "trashed", ids });
			return { ok: true as const };
		}),

	restore: authedProcedure
		.input(NoteIdInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const { store } = notesOf(ctx);
			const busy = deletingOf(store);
			if (withDescendants(store.tree(), input.id).some((id) => busy.has(id)))
				throw new NeoError("CONFLICT", "That note is being deleted");
			const ids = store.restore(input.id);
			done(ctx, "restore", input.id, { kind: "restored", ids });
			return { ok: true as const };
		}),

	deleteForever: authedProcedure
		.input(NoteIdInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const { store, files } = notesOf(ctx);
			// The attachments of the note and of everything under it go first: a storage that cannot be reached stops the
			// delete (the note stays in the trash) instead of leaving files nobody can reach. Only a trashed note is purged;
			// a live one is left to the store, which answers CONFLICT.
			const subtree = withDescendants(store.tree(), input.id);
			const busy = deletingOf(store);
			if (subtree.some((id) => busy.has(id)))
				throw new NeoError("CONFLICT", "That note is already being deleted");
			// An upload that started before the note went to the trash is still running: its file would land after the purge.
			if (
				files &&
				subtree.some((id) => files.attachments.activeUploads(id) > 0)
			)
				throw new NeoError(
					"CONFLICT",
					"A file is still being uploaded into that note; try again in a moment",
				);
			// Marked until the rows are gone (or the delete failed): a restore meanwhile is refused, so the files of a note
			// that comes back are never the ones removed here.
			for (const id of subtree) busy.add(id);
			try {
				if (files && store.get(input.id)?.trashedAt != null) {
					// What another page or version still uses becomes that page's, so the purge below leaves it.
					await keepSharedFiles(
						{ db: ctx.deps.db, store },
						new Set(subtree),
						busy,
					);
					for (const id of subtree) {
						try {
							await files.attachments.purgeNote(id);
						} catch (error) {
							if (error instanceof AttachmentFailure)
								throw new NeoError(
									"UNAVAILABLE",
									`The attachments could not be deleted, so the note was kept: ${error.message}`,
								);
							throw error;
						}
					}
				}
				const ids = store.deleteForever(input.id);
				done(ctx, "delete", input.id, { kind: "deleted", ids });
			} finally {
				for (const id of subtree) busy.delete(id);
			}
			return { ok: true as const };
		}),

	setTags: authedProcedure
		.input(NoteSetTagsInput)
		.output(NoteNode)
		.mutation(({ ctx, input }) => {
			const node = notesOf(ctx).store.setTags(input.id, input.tags);
			done(ctx, "tags", node.id, { kind: "tree", ids: [node.id] });
			return node;
		}),

	search: authedProcedure
		.input(NoteSearchInput)
		.output(z.array(NoteNode))
		.query(({ ctx, input }) =>
			notesOf(ctx).store.search(input.query, input.tag),
		),

	/** Where the files and the JSON backup are kept, how full that is, and how the copy is doing. */
	status: authedProcedure.output(NotesStatus).query(({ ctx }) => {
		const { files } = notesOf(ctx);
		return files ? files.status() : NO_STORAGE;
	}),

	/** The NAS shares the notes may be kept on (set up for Docker, writable) and the one chosen now. */
	shares: authedProcedure
		.output(NotesShares)
		.query(({ ctx }) =>
			listNotesShares({ db: ctx.deps.db, nas: notesOf(ctx).nas ?? null }),
		),

	/**
	 * Chooses the NAS share for the files and the copy (null: this machine's data directory). Needs a signed-in session. Files
	 * already stored are not moved, so it is refused once there are attachments; the copy is written anew to the new place.
	 */
	chooseShare: authedProcedure
		.input(NotesChooseShareInput)
		.output(NotesStatus)
		.mutation(async ({ ctx, input }) => {
			const { files, nas, bind } = notesOf(ctx);
			if (!files)
				throw new NeoError("UNAVAILABLE", "Notes storage is not set up");
			const db = ctx.deps.db;
			const previous = readNotesStorageSettings(db).share;
			// Checked again right before the choice is stored (after the share was looked up): no upload may be running, because
			// it resolved the old place, and no attachment may exist there, because files are not moved. Rows of notes that are gone
			// count too (their files are still on the old share), so what the sweep can remove is removed first.
			const refuseWhileBusy = () => {
				if (previous === input.share) return;
				if (files.attachments.activeUploads() > 0)
					throw new NeoError(
						"CONFLICT",
						"A file is being uploaded; try again when it is done",
					);
				if (files.attachments.rowCount() > 0)
					throw new NeoError(
						"CONFLICT",
						"Notes already has attachments on the current storage and cannot move them yet; delete them first",
					);
			};
			if (previous !== input.share && files.attachments.rowCount() > 0) {
				// Best effort: a storage that is not usable leaves the rows, and the check below refuses.
				await files.attachments.sweep().catch(() => {});
			}
			refuseWhileBusy();
			// Away from a share to this machine's disk: the bind is taken down BEFORE the choice is stored. Until then the share is
			// still the chosen one and its root reads "down", so nothing is written anywhere in between; if the helper cannot take
			// the bind down (neo itself has a file open there) the old choice was never changed.
			if (bind && input.share === null && previous !== null) {
				const stopped = bind.stop();
				try {
					await stopped;
				} catch (error) {
					void bind.sync().catch(() => {});
					throw new NeoError(
						"UNAVAILABLE",
						`The Notes folder of the share could not be released: ${error instanceof Error ? error.message : "unknown error"}`,
					);
				}
			}
			const releasedBind =
				bind !== undefined && input.share === null && previous !== null;
			try {
				await chooseNotesShare(
					{ db, nas: nas ?? null },
					input.share,
					ctx.deps.clock(),
					refuseWhileBusy,
				);
			} catch (error) {
				// refused after the bind was taken down: the old share is still the chosen one, so it is bound again
				if (releasedBind) void bind.sync().catch(() => {});
				throw error;
			}
			if (releasedBind) {
				// a request for the old bind that came in meanwhile must not leave it mounted
				void bind.sync().catch(() => {});
			} else if (bind) {
				try {
					await bind.sync();
				} catch (error) {
					// The share did not bind: the old choice stands, as if nothing had happened.
					storeNotesShare(db, previous, ctx.deps.clock());
					void bind.sync().catch(() => {});
					throw new NeoError(
						"UNAVAILABLE",
						`The Notes folder on that share could not be set up: ${error instanceof Error ? error.message : "unknown error"}`,
					);
				}
			}
			audit(ctx, "storage", input.share ?? "local");
			files.backup.scheduleAll();
			return files.status();
		}),
});

/** The status of a Notes without a storage service (tests that only need the tree). */
const NO_STORAGE: NotesStatus = {
	storage: {
		kind: "unconfigured",
		share: null,
		warning: null,
		freeBytes: null,
	},
	backup: { lastOk: null, lastError: null, pending: 0 },
	filesBytes: 0,
};

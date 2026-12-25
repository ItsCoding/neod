import {
	isBlankPage,
	isTooDeepForVersion,
	NeoError,
	NOTES_TOO_DEEP,
	NotesVersionsSettings,
	NotesVersionsState,
	NoteVersionContent,
	NoteVersionIdInput,
	NoteVersionInfo,
	NoteVersionKeepInput,
	NoteVersionKeepNowInput,
	NoteVersionPageInput,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { NotesService } from "../notes/events.js";
import { createNoteContentSource } from "../notes/readers.js";
import { restoreVersion } from "../notes/version-restore.js";
import { canonicalContent, type StoredVersion } from "../notes/versions.js";
import { router } from "../trpc.js";
import { notesProcedure } from "./notes-reserved.js";
import { Ok } from "./stub.js";

// `notes.versions.*`: the kept versions of pages. Looking needs view on Notes, everything else change (the access map goes by
// query and mutation). A page in the trash only shows its versions. The audit gets ids, never the name of a version.

/** `notesOf`: the Notes service of the request, or NOT_FOUND while the feature is off. */
export function notesVersionsRouter(notesOf: (ctx: Context) => NotesService) {
	const of = (ctx: Context) => {
		const notes = notesOf(ctx);
		if (!notes.versions)
			throw new NeoError("UNAVAILABLE", "Page versions are not set up");
		return { ...notes, versions: notes.versions };
	};

	/** The page, also one in the trash. */
	const page = (ctx: Context, noteId: string) => {
		const node = of(ctx).store.get(noteId);
		if (node?.kind !== "page") throw new NeoError("NOT_FOUND", "No such page");
		return node;
	};
	/** The page for a change: not one in the trash. */
	const livePage = (ctx: Context, noteId: string) => {
		const node = page(ctx, noteId);
		if (node.trashedAt !== null)
			throw new NeoError("NOT_FOUND", "No such page");
		return node;
	};
	const version = (ctx: Context, id: string): StoredVersion => {
		const found = of(ctx).versions.get(id);
		if (!found) throw new NeoError("NOT_FOUND", "No such version");
		return found;
	};

	/** The versions with the names their devices have now. */
	const shown = (
		ctx: Context,
		rows: StoredVersion[],
	): z.infer<typeof NoteVersionInfo>[] => {
		const names = new Map(
			ctx.deps.auth.devices.list().map((d) => [d.id, d.name]),
		);
		return rows.map((row) => ({
			...row,
			device:
				row.device === "assistant"
					? "Assistant"
					: (names.get(row.device) ?? null),
		}));
	};
	const one = (ctx: Context, id: string) =>
		shown(ctx, [version(ctx, id)])[0] as z.infer<typeof NoteVersionInfo>;

	const audit = (ctx: Context, action: string, target: string) =>
		writeAudit(ctx.deps.db, ctx.deps.clock(), {
			...auditActor(ctx),
			action: `notes.versions.${action}`,
			target,
			ip: ctx.ip,
		});

	const rename = (ctx: Context, id: string, name: string | null) => {
		livePage(ctx, version(ctx, id).noteId);
		of(ctx).versions.setName(id, name);
		audit(ctx, name === null ? "unname" : "keep", id);
		return one(ctx, id);
	};

	return router({
		list: notesProcedure
			.input(NoteVersionPageInput)
			.output(z.array(NoteVersionInfo))
			.query(({ ctx, input }) => {
				page(ctx, input.noteId);
				return shown(ctx, of(ctx).versions.list(input.noteId));
			}),

		get: notesProcedure
			.input(NoteVersionIdInput)
			.output(NoteVersionContent)
			.query(({ ctx, input }) => ({
				...one(ctx, input.id),
				content: of(ctx).versions.content(input.id),
			})),

		/** How many versions go when this note is deleted for good (a folder: with everything below it). */
		count: notesProcedure
			.input(NoteVersionPageInput)
			.output(z.object({ count: z.number(), named: z.number() }))
			.query(({ ctx, input }) => {
				const { store, versions } = of(ctx);
				const tree = store.tree();
				const ids = [input.noteId];
				for (let i = 0; i < ids.length; i += 1)
					for (const node of tree)
						if (node.parentId === ids[i]) ids.push(node.id);
				return versions.count(ids);
			}),

		keep: notesProcedure
			.input(NoteVersionKeepInput)
			.output(NoteVersionInfo)
			.mutation(({ ctx, input }) => rename(ctx, input.id, input.name)),

		unname: notesProcedure
			.input(NoteVersionIdInput)
			.output(NoteVersionInfo)
			.mutation(({ ctx, input }) => rename(ctx, input.id, null)),

		keepNow: notesProcedure
			.input(NoteVersionKeepNowInput)
			.output(NoteVersionInfo)
			.mutation(async ({ ctx, input }) => {
				const { store, versions } = of(ctx);
				const node = livePage(ctx, input.noteId);
				const content = await createNoteContentSource(store).slateJson(node.id);
				if (isBlankPage(content ?? []))
					throw new NeoError(
						"INVALID",
						"There is nothing on this page to keep",
					);
				if (isTooDeepForVersion(content))
					throw new NeoError("INVALID", NOTES_TOO_DEEP);
				const last = versions.lastEdit(node.id);
				const id = versions.save({
					noteId: node.id,
					at: last?.at ?? node.updatedAt,
					device: last?.device ?? "",
					reason: "edit",
					name: input.name,
					json: canonicalContent(content ?? []),
				});
				audit(ctx, "keep", id);
				return one(ctx, id);
			}),

		restore: notesProcedure
			.input(NoteVersionIdInput)
			.output(z.object({ keptId: z.string().nullable() }))
			.mutation(({ ctx, input }) => {
				const { versions, live } = of(ctx);
				const { noteId } = version(ctx, input.id);
				livePage(ctx, noteId);
				if (!live)
					throw new NeoError("UNAVAILABLE", "Editing text is not available");
				const done = restoreVersion(
					versions,
					live,
					input.id,
					noteId,
					(ctx.session as { deviceId: string }).deviceId,
				);
				audit(ctx, "restore", input.id);
				return done;
			}),

		settings: router({
			get: notesProcedure
				.output(NotesVersionsState)
				.query(({ ctx }) => of(ctx).versions.state()),

			set: notesProcedure
				.input(NotesVersionsSettings)
				.output(Ok)
				.mutation(({ ctx, input }) => {
					of(ctx).versions.setSettings(input);
					audit(ctx, "settings", "versions");
					return { ok: true as const };
				}),
		}),
	});
}

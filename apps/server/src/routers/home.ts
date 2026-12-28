import {
	fitsGrid,
	HOME_LAYOUT_VERSION,
	HomeLayout,
	HomeLayoutResetInput,
	HomeLayoutSetInput,
	NeoError,
	NoteIdInput,
} from "@neo/shared";
import { z } from "zod";
import { textOfSlate } from "../assistant/tools/notes-text.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	readHomeLayout,
	resetHomeLayoutClass,
	setHomeLayoutClass,
} from "../home/layout.js";
import {
	createNoteContentSource,
	createNoteTreeReader,
} from "../notes/readers.js";
import { authedProcedure, router } from "../trpc.js";
import { requireOwnerSession } from "./auth.js";
import { featureOn } from "./machines.js";
import { notesProcedure } from "./notes-reserved.js";

/** The most characters of a note the Notes tile gets; the tile shows a few lines of it. */
const NOTE_TILE_CHARS = 2000;

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

/** A page opened before an update counts other columns: it may not change the layout. */
const countsTheSameColumns = (version: number | undefined) => {
	if (version !== HOME_LAYOUT_VERSION)
		throw new NeoError(
			"INVALID",
			"neod was updated. Reload the page to change the layout.",
		);
};

/** The signed-in owner (an authed procedure has a session). */
const ownerOf = (ctx: Context): string => {
	if (!ctx.session) throw new NeoError("UNAUTHENTICATED", "Sign in first");
	return ctx.session.ownerId;
};

/**
 * The Overview's layout (spec 2026-12-15 section 7): one record per owner with one entry per width class, so it follows the owner
 * across browsers. Reading is for any session; changing it is the owner's own browser session (like the desktop preferences, it is
 * audited).
 */
export const homeRouter = router({
	layout: router({
		get: authedProcedure.output(HomeLayout).query(({ ctx }) => {
			featureOn(ctx, "home");
			return readHomeLayout(ctx.deps.db, ownerOf(ctx));
		}),

		/** Replaces one width class; a layout needs unique ids and tiles that end inside its columns. */
		set: authedProcedure
			.input(HomeLayoutSetInput)
			.output(HomeLayout)
			.mutation(({ ctx, input }) => {
				featureOn(ctx, "home");
				requireOwnerSession(ctx);
				countsTheSameColumns(input.version);
				const ids = input.placements.map((p) => p.id);
				if (new Set(ids).size !== ids.length)
					throw new NeoError("INVALID", "Two tiles have the same id");
				if (!input.placements.every((p) => fitsGrid(input.widthClass, p)))
					throw new NeoError("INVALID", "A tile does not fit the grid");
				const next = setHomeLayoutClass(
					ctx.deps.db,
					ownerOf(ctx),
					input.widthClass,
					input.placements,
					ctx.deps.clock(),
				);
				audit(ctx, "home.layout.set", input.widthClass);
				return next;
			}),

		/** This width class shows its default layout again; the other classes keep theirs. */
		reset: authedProcedure
			.input(HomeLayoutResetInput)
			.output(HomeLayout)
			.mutation(({ ctx, input }) => {
				featureOn(ctx, "home");
				requireOwnerSession(ctx);
				countsTheSameColumns(input.version);
				const next = resetHomeLayoutClass(
					ctx.deps.db,
					ownerOf(ctx),
					input.widthClass,
					ctx.deps.clock(),
				);
				audit(ctx, "home.layout.reset", input.widthClass);
				return next;
			}),
	}),

	/**
	 * The text of one page for the Notes tile: the Markdown-ish text the Assistant's `notes_read` returns, cut to a tile's worth. A
	 * read of Notes (the access map judges it under `notes`); a folder, a trashed page and an unknown id are not found.
	 */
	noteText: notesProcedure
		.input(NoteIdInput)
		.output(z.strictObject({ text: z.string(), cut: z.boolean() }))
		.query(async ({ ctx, input }) => {
			const notes = ctx.services.notes;
			if (!ctx.deps.config.features.includes("notes") || !notes)
				throw new NeoError("NOT_FOUND", "Not found");
			const node = createNoteTreeReader(notes.store).get(input.id);
			if (node?.kind !== "page" || node.trashedAt !== null)
				throw new NeoError("NOT_FOUND", "There is no such note");
			const slate = await createNoteContentSource(notes.store).slateJson(
				node.id,
			);
			return textOfSlate(slate ?? [], NOTE_TILE_CHARS);
		}),
});

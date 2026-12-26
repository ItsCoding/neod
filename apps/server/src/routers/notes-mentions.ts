import { type NotesNaming, NotesNamingInput, PAGE_TARGET } from "@neo/shared";
import type { Context } from "../context.js";
import type { NotesService } from "../notes/events.js";
import { router } from "../trpc.js";
import { notesProcedure } from "./notes-reserved.js";
import { hiddenKinds } from "./notes-things.js";

// `notes.mentions.*`: which pages name a page or a thing. Reading Notes is what it takes (the access map judges it under
// `notes`); for a thing its own app must be open on this network too.

/** `notesOf`: throws NOT_FOUND while Notes is off. */
export function notesMentionsRouter(notesOf: (ctx: Context) => NotesService) {
	return router({
		naming: notesProcedure
			.input(NotesNamingInput)
			.query(async ({ ctx, input }): Promise<NotesNaming> => {
				const { mentions } = notesOf(ctx);
				const { kind, ref } = input;
				if (kind !== PAGE_TARGET && hiddenKinds(ctx).has(kind))
					return { pages: [], reading: false };
				// What was typed a moment ago is listed too; the first reading of all pages is not waited for.
				const reading = mentions?.reading() ?? false;
				const read = mentions?.flush();
				if (!reading) await read;
				return { pages: mentions?.naming(kind, ref) ?? [], reading };
			}),
	});
}

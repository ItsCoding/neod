import { NotesNamingInput, PAGE_TARGET } from "@neo/shared";
import type { Context } from "../context.js";
import type { NotesService } from "../notes/events.js";
import { authedProcedure, router } from "../trpc.js";
import { hiddenKinds } from "./notes-things.js";

// `notes.mentions.*`: which pages name a page or a thing. Reading Notes is what it takes (the access map judges it under
// `notes`); for a thing its own app must be open on this network too.

/** `notesOf`: throws NOT_FOUND while Notes is off. */
export function notesMentionsRouter(notesOf: (ctx: Context) => NotesService) {
	return router({
		naming: authedProcedure
			.input(NotesNamingInput)
			.query(async ({ ctx, input }) => {
				const { mentions } = notesOf(ctx);
				const { kind, ref } = input;
				if (kind !== PAGE_TARGET && hiddenKinds(ctx).has(kind)) return [];
				// What was typed a moment ago is listed too.
				await mentions?.flush();
				return mentions?.naming(kind, ref) ?? [];
			}),
	});
}

import {
	NotesThingsSearchInput,
	NotesThingsStatusInput,
	THING_KINDS,
	type ThingKind,
} from "@neo/shared";
import { levelsOn } from "../access/enforce.js";
import type { AppId } from "../access/policy.js";
import type { AppServices, Context } from "../context.js";
import { createThings, type Things } from "../notes/things.js";
import { thingParts } from "../notes/things-sources.js";
import { router } from "../trpc.js";
import { notesProcedure } from "./notes-reserved.js";

// `notes.things.*`: names and status of neod's own things. Reading Notes is what it takes (the access map judges it under
// `notes`); on top, a thing is told nothing about while its own app is closed on the network the request comes from.

const APP_OF: Record<ThingKind, AppId> = {
	machine: "machines",
	stack: "docker",
	container: "docker",
	share: "settings",
	backup: "settings",
	server: "shells",
};

/** The kinds whose app is closed on the network the request comes from. */
export function hiddenKinds(ctx: Context): ReadonlySet<ThingKind> {
	if (!ctx.network) return new Set(THING_KINDS);
	const levels = levelsOn(ctx.deps.db, ctx.network);
	return new Set(
		THING_KINDS.filter((kind) => levels[APP_OF[kind]] === "hidden"),
	);
}

/** One feed for the whole app, so that its short memory serves every request. */
const feeds = new WeakMap<AppServices, Things>();

function thingsOf(ctx: Context): Things {
	let things = feeds.get(ctx.services);
	if (!things) {
		things = createThings({
			parts: thingParts(ctx.services, ctx.deps),
			clock: ctx.deps.clock,
		});
		feeds.set(ctx.services, things);
	}
	return things;
}

/** `notesOn`: throws NOT_FOUND while Notes is off. */
export function notesThingsRouter(notesOn: (ctx: Context) => unknown) {
	return router({
		search: notesProcedure
			.input(NotesThingsSearchInput)
			.query(({ ctx, input }) => {
				notesOn(ctx);
				return thingsOf(ctx).search(input, hiddenKinds(ctx));
			}),

		status: notesProcedure
			.input(NotesThingsStatusInput)
			.query(async ({ ctx, input }) => {
				notesOn(ctx);
				return {
					things: await thingsOf(ctx).status(input.refs, hiddenKinds(ctx)),
				};
			}),
	});
}

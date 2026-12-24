import {
	NeoError,
	NoteNode,
	NotesDbApplyInput,
	NotesDbCreateInput,
	NotesDbEntriesInput,
	NotesDbEntryInput,
	NotesDbIdInput,
	NotesDbPlanTypeInput,
} from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { NotesService } from "../notes/events.js";
import { authedProcedure, router } from "../trpc.js";

// `notes.db.*`: Notes databases. Reading needs view on Notes, everything else change (the access map goes by query and
// mutation). The audit gets the id of the database, never a title, a column or a value.

/** `notesOf`: the Notes service of the request, or NOT_FOUND while the feature is off. */
export function notesDbRouter(notesOf: (ctx: Context) => NotesService) {
	const of = (ctx: Context) => {
		const notes = notesOf(ctx);
		if (!notes.databases)
			throw new NeoError("UNAVAILABLE", "Databases are not set up");
		return { ...notes, databases: notes.databases };
	};
	const device = (ctx: Context) =>
		(ctx.session as { deviceId: string }).deviceId;
	const audit = (ctx: Context, action: string, target: string) =>
		writeAudit(ctx.deps.db, ctx.deps.clock(), {
			...auditActor(ctx),
			action: `notes.db.${action}`,
			target,
			ip: ctx.ip,
		});

	// The answers are not checked against a schema on their way out: a page of entries is large and the types say enough.
	return router({
		create: authedProcedure
			.input(NotesDbCreateInput)
			.output(NoteNode)
			.mutation(({ ctx, input }) => {
				const { databases, events } = of(ctx);
				const node = databases.create(input, device(ctx));
				audit(ctx, "create", node.id);
				events.emit({ kind: "tree", ids: [node.id] });
				return node;
			}),

		get: authedProcedure
			.input(NotesDbIdInput)
			.query(({ ctx, input }) => of(ctx).databases.get(input.id)),

		entries: authedProcedure
			.input(NotesDbEntriesInput)
			.query(({ ctx, input }) => of(ctx).databases.entries(input)),

		entry: authedProcedure
			.input(NotesDbEntryInput)
			.query(({ ctx, input }) =>
				of(ctx).databases.entry(input.id, input.entryId),
			),

		// Not `apply`: tRPC reserves that name.
		change: authedProcedure
			.input(NotesDbApplyInput)
			.mutation(({ ctx, input }) => {
				const answer = of(ctx).databases.apply(input, device(ctx));
				audit(ctx, "change", input.id);
				return answer;
			}),

		planType: authedProcedure
			.input(NotesDbPlanTypeInput)
			.query(({ ctx, input }) => of(ctx).databases.planType(input)),
	});
}

import {
	NeoError,
	NoteNode,
	NotesDbApplyInput,
	NotesDbCreateInput,
	NotesDbEntriesInput,
	NotesDbEntryInput,
	type NotesDbEvent,
	NotesDbIdInput,
	NotesDbPlanTypeInput,
	NotesDbWatchInput,
} from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { deleteNoteForever } from "../notes/delete-note.js";
import type { NotesService } from "../notes/events.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";

/** More unsent events than this and the device reads anew. */
const QUEUED_MAX = 50;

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
			.mutation(async ({ ctx, input }) => {
				const notes = of(ctx);
				const done = notes.databases.apply(input, device(ctx));
				for (const action of done.audit) audit(ctx, action, input.id);
				// The pages of entries deleted for good. One whose files cannot be removed now stays in the trash.
				for (const pageId of done.purgePages) {
					try {
						const ids = await deleteNoteForever(ctx.deps.db, notes, pageId);
						notes.events.emit({ kind: "deleted", ids });
					} catch (error) {
						if (!(error instanceof NeoError)) throw error;
					}
				}
				return done.answer;
			}),

		openPage: authedProcedure
			.input(NotesDbEntryInput)
			.mutation(({ ctx, input }) => {
				const { pageId, created } = of(ctx).databases.openPage(
					input.id,
					input.entryId,
					device(ctx),
				);
				if (created) audit(ctx, "openPage", pageId);
				return { pageId };
			}),

		watch: authedProcedure
			.input(NotesDbWatchInput)
			.subscription(async function* ({ ctx, input, signal }) {
				const { databases } = of(ctx);
				const queue: NotesDbEvent[] = [];
				let wake = () => {};
				const push = (event: NotesDbEvent) => {
					queue.push(event);
					if (queue.length > QUEUED_MAX)
						queue.splice(0, queue.length, { reset: true });
					wake();
				};
				const watch = databases.watch(input.id, input.rev, push);
				const abort = () => wake();
				signal?.addEventListener("abort", abort);
				try {
					queue.unshift(...watch.missed);
					while (!signal?.aborted) {
						const event = queue.shift();
						if (!event) {
							if (!databases.exists(input.id)) return;
							await new Promise<void>((resolve) => {
								wake = resolve;
							});
							continue;
						}
						// The context was built when the socket opened: a revoked or expired session must not keep receiving.
						if (!ctx.session || !sessionActive(ctx, ctx.session))
							throw new NeoError("UNAUTHENTICATED", "Sign in first");
						if ("reset" in event || event.device === null) yield event;
						else {
							const known = ctx.deps.auth.devices
								.list()
								.find((d) => d.id === event.device);
							yield { ...event, device: known?.name ?? null };
						}
					}
				} finally {
					signal?.removeEventListener("abort", abort);
					watch.stop();
				}
			}),

		planType: authedProcedure
			.input(NotesDbPlanTypeInput)
			.query(({ ctx, input }) => of(ctx).databases.planType(input)),
	});
}

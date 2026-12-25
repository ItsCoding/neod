import { hostname } from "node:os";
import {
	NeoError,
	NoteNode,
	NotesDbApplyInput,
	NotesDbByPageInput,
	NotesDbCreateInput,
	NotesDbDeletedInput,
	NotesDbDiscardListInput,
	NotesDbEntriesInput,
	NotesDbEntryInput,
	type NotesDbEvent,
	NotesDbFromListInput,
	NotesDbIdInput,
	NotesDbKeepVersionInput,
	NotesDbPlanTypeInput,
	NotesDbQuickAddInput,
	NotesDbRangeInput,
	NotesDbReminderTimeInput,
	NotesDbRestoreVersionInput,
	NotesDbTickInput,
	NotesDbTodosInput,
	type NotesDbVersionContent,
	type NotesDbVersionInfo,
	NotesDbVersionInput,
	NotesDbWatchInput,
} from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { LookStore } from "../look/store.js";
import type { StoredDbVersion } from "../notes/db-versions.js";
import { deleteNoteForever } from "../notes/delete-note.js";
import type { NotesService } from "../notes/events.js";
import { router, sessionActive } from "../trpc.js";
import { notesProcedure } from "./notes-reserved.js";

/** More unsent events than this and the device reads anew. */
const QUEUED_MAX = 50;
/** Changes within this time after a first one are said with it: the to-dos are read once. */
const BURST_MS = 250;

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
	/** The database, read into memory without holding up the server. */
	const warmed = async (ctx: Context, id: string) => {
		const notes = of(ctx);
		await notes.databases.warm(id);
		return notes;
	};
	const reminders = (ctx: Context) => {
		const found = notesOf(ctx).reminders;
		if (!found) throw new NeoError("UNAVAILABLE", "Reminders are not set up");
		return found;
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

	/** With the names the devices have now. */
	const named = <T extends { device: string }>(ctx: Context, rows: T[]) => {
		const names = new Map(
			ctx.deps.auth.devices.list().map((d) => [d.id, d.name]),
		);
		return rows.map((row) => ({
			...row,
			device: names.get(row.device) ?? null,
		}));
	};
	const history = (ctx: Context) => of(ctx).databases.history;
	const version = (ctx: Context, row: StoredDbVersion) =>
		named(ctx, [row])[0] as NotesDbVersionInfo;

	const historyRouter = router({
		entry: notesProcedure
			.input(NotesDbEntryInput)
			.query(async ({ ctx, input }) => {
				await warmed(ctx, input.id);
				return named(ctx, history(ctx).entry(input.id, input.entryId));
			}),

		deleted: notesProcedure
			.input(NotesDbDeletedInput)
			.query(async ({ ctx, input }) => {
				await warmed(ctx, input.id);
				return history(ctx).deleted(input);
			}),

		versions: notesProcedure
			.input(NotesDbIdInput)
			.query(({ ctx, input }) => named(ctx, history(ctx).versions(input.id))),

		versionContent: notesProcedure
			.input(NotesDbVersionInput)
			.query(
				({ ctx, input }) =>
					named(ctx, [
						history(ctx).versionContent(input.id, input.versionId),
					])[0] as NotesDbVersionContent,
			),

		keepVersion: notesProcedure
			.input(NotesDbKeepVersionInput)
			.mutation(({ ctx, input }) => {
				const kept = history(ctx).keepVersion(input, device(ctx));
				audit(
					ctx,
					input.name === null ? "version.unname" : "version.keep",
					input.id,
				);
				return version(ctx, kept);
			}),

		restoreVersion: notesProcedure
			.input(NotesDbRestoreVersionInput)
			.mutation(async ({ ctx, input }) => {
				await warmed(ctx, input.id);
				const done = history(ctx).restoreVersion(input, device(ctx));
				for (const action of done.audit) audit(ctx, action, input.id);
				return done.answer;
			}),
	});

	// The answers are not checked against a schema on their way out: a page of entries is large and the types say enough.
	return router({
		history: historyRouter,

		create: notesProcedure
			.input(NotesDbCreateInput)
			.output(NoteNode)
			.mutation(({ ctx, input }) => {
				const { databases, events } = of(ctx);
				const node = databases.create(input, device(ctx));
				audit(ctx, "create", node.id);
				events.emit({ kind: "tree", ids: [node.id] });
				return node;
			}),

		get: notesProcedure.input(NotesDbIdInput).query(async ({ ctx, input }) => ({
			...(await (await warmed(ctx, input.id)).databases.get(input.id)),
			// What the owner named this server, as `host.info` says it.
			serverName: new LookStore(ctx.deps.db).local().name ?? hostname(),
		})),

		entries: notesProcedure
			.input(NotesDbEntriesInput)
			.query(async ({ ctx, input }) =>
				(await warmed(ctx, input.id)).databases.entries(input),
			),

		todos: notesProcedure
			.input(NotesDbTodosInput)
			.query(({ ctx, input }) => of(ctx).databases.todos(input)),

		reminders: notesProcedure.query(({ ctx }) => reminders(ctx).status()),

		setReminderTime: notesProcedure
			.input(NotesDbReminderTimeInput)
			.mutation(({ ctx, input }) => {
				const status = reminders(ctx).setDayTime(input.time);
				audit(ctx, "reminderTime", "notes");
				return status;
			}),

		// A word, without a value: the to-dos may be others now. Also once at the start, for what a device missed.
		todosChanged: notesProcedure.subscription(async function* ({
			ctx,
			signal,
		}) {
			const { databases } = of(ctx);
			let changed = true;
			let wake = () => {};
			const stop = databases.onChange(() => {
				changed = true;
				wake();
			});
			const abort = () => wake();
			signal?.addEventListener("abort", abort);
			try {
				let burst = 0;
				while (!signal?.aborted) {
					if (!changed) {
						await new Promise<void>((resolve) => {
							wake = resolve;
						});
						continue;
					}
					if (burst) await new Promise((resolve) => setTimeout(resolve, burst));
					burst = BURST_MS;
					changed = false;
					// The context was built when the socket opened: a revoked or expired session must not keep receiving.
					if (!ctx.session || !sessionActive(ctx, ctx.session))
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					yield {};
				}
			} finally {
				signal?.removeEventListener("abort", abort);
				stop();
			}
		}),

		range: notesProcedure
			.input(NotesDbRangeInput)
			.query(({ ctx, input }) => of(ctx).databases.range(input)),

		entry: notesProcedure
			.input(NotesDbEntryInput)
			.query(async ({ ctx, input }) =>
				(await warmed(ctx, input.id)).databases.entry(input.id, input.entryId),
			),

		entryByPage: notesProcedure
			.input(NotesDbByPageInput)
			.query(({ ctx, input }) => of(ctx).databases.entryByPage(input.pageId)),

		// Not `apply`: tRPC reserves that name.
		change: notesProcedure
			.input(NotesDbApplyInput)
			.mutation(async ({ ctx, input }) => {
				const notes = await warmed(ctx, input.id);
				const done = notes.databases.apply(input, device(ctx));
				for (const action of done.audit) audit(ctx, action, input.id);
				// The pages of entries deleted for good. One whose files cannot be removed now stays in the trash.
				let pagesKept = 0;
				for (const pageId of done.purgePages) {
					try {
						const ids = await deleteNoteForever(ctx.deps.db, notes, pageId);
						notes.events.emit({ kind: "deleted", ids });
					} catch (error) {
						if (!(error instanceof NeoError)) throw error;
						pagesKept++;
					}
				}
				return pagesKept > 0 ? { ...done.answer, pagesKept } : done.answer;
			}),

		quickAdd: notesProcedure
			.input(NotesDbQuickAddInput)
			.mutation(({ ctx, input }) => {
				const { databases, events } = of(ctx);
				const done = databases.quickAdd(input, device(ctx));
				for (const action of done.audit)
					audit(ctx, action, done.answer.databaseId);
				if (done.made) events.emit({ kind: "tree", ids: [done.made] });
				return done.answer;
			}),

		fromList: notesProcedure
			.input(NotesDbFromListInput)
			.mutation(async ({ ctx, input }) => {
				const { databases, events } = of(ctx);
				const done = await databases.fromList(input, device(ctx));
				for (const action of done.audit) audit(ctx, action, done.answer.id);
				if (done.made.length > 0) events.emit({ kind: "tree", ids: done.made });
				return done.answer;
			}),

		discardList: notesProcedure
			.input(NotesDbDiscardListInput)
			.mutation(({ ctx, input }) => {
				const { databases, events } = of(ctx);
				const ids = databases.discardList(input);
				if (ids.length > 0) {
					audit(ctx, "trash", input.id);
					events.emit({ kind: "trashed", ids });
				}
				return { trashed: ids.length > 0 };
			}),

		// A value of a cell: no audit line, as for any other.
		tick: notesProcedure
			.input(NotesDbTickInput)
			.mutation(({ ctx, input }) => of(ctx).databases.tick(input, device(ctx))),

		openPage: notesProcedure
			.input(NotesDbEntryInput)
			.mutation(async ({ ctx, input }) => {
				const { databases } = await warmed(ctx, input.id);
				const { pageId, created } = databases.openPage(
					input.id,
					input.entryId,
					device(ctx),
				);
				if (created) audit(ctx, "openPage", input.id);
				return { pageId };
			}),

		watch: notesProcedure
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

		planType: notesProcedure
			.input(NotesDbPlanTypeInput)
			.query(async ({ ctx, input }) =>
				(await warmed(ctx, input.id)).databases.planType(input),
			),
	});
}

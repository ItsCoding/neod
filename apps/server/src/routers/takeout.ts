import {
	ICloudImmichTarget,
	ItemJob,
	NeoError,
	TakeoutApplyInput,
	TakeoutCreateFolderInput,
	TakeoutDuplicateGroupsInput,
	TakeoutDuplicatePage,
	TakeoutDuplicates,
	TakeoutFolderList,
	TakeoutFoldersInput,
	TakeoutImmichConnectInput,
	TakeoutMoveInput,
	TakeoutMovePreview,
	TakeoutMoveState,
	TakeoutPlanMakeInput,
	TakeoutPlanPage,
	TakeoutPlanRowsInput,
	TakeoutRecheckInput,
	TakeoutReportPage,
	TakeoutReportRowsInput,
	TakeoutReportTiles,
	TakeoutSetFoldersInput,
	TakeoutStackInput,
	TakeoutSuggestions,
	TakeoutSurvey,
	TakeoutUndoInput,
	TakeoutUnstackInput,
	TakeoutView,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	authedProcedure,
	criticalProcedure,
	requirePanelSession,
	router,
} from "../trpc.js";
import { Ok } from "./stub.js";

// The Google Photos import (`backups.takeout`). `view` is counts and states only: an API token and the Assistant may read it.
// Everything that shows a name from the owner's folder (the folder lists, the parts) and everything that starts or stops a job
// is for the owner at the panel; choosing the folders is confirmed again (`criticalProcedure`).

const NEEDS = "The Google Photos import needs Docker backups on a Linux host.";

function takeoutOf(ctx: Context) {
	requirePanelSession(ctx);
	const service = ctx.services.takeout;
	if (!service) throw new NeoError("UNAVAILABLE", NEEDS);
	return service;
}

function moverOf(ctx: Context) {
	const mover = takeoutOf(ctx).move;
	if (!mover) throw new NeoError("UNAVAILABLE", NEEDS);
	return mover;
}

/** Written after the action succeeded. */
const audit = (ctx: Context, action: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: `backup.takeout.${action}`,
		target: "takeout",
		ip: ctx.ip,
	});

/** The same with counts and ids in `detail` (never a name from the owner's folder). */
const auditWith = (
	ctx: Context,
	action: string,
	detail: Record<string, unknown>,
) => {
	const actor = auditActor(ctx);
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...actor,
		action: `backup.takeout.${action}`,
		target: "takeout",
		ip: ctx.ip,
		detail: { ...("detail" in actor ? actor.detail : {}), ...detail },
	});
};

const ok = { ok: true as const };

export const takeoutRouter = router({
	view: authedProcedure.output(TakeoutView).query(({ ctx }) => {
		const service = ctx.services.takeout;
		if (!service)
			return {
				available: false,
				reason: NEEDS,
				settings: null,
				archivePath: null,
				disk: null,
				survey: null,
				lastImport: null,
				active: null,
				audit: null,
				auditFailed: null,
				auditStale: false,
				plan: null,
				planFailed: null,
				applies: [],
				repairBlocked: NEEDS,
				immich: { connected: false, container: null, source: null, own: false },
			};
		return service.view();
	}),

	folders: authedProcedure
		.input(TakeoutFoldersInput)
		.output(TakeoutFolderList)
		.query(({ ctx, input }) => takeoutOf(ctx).folders(input)),

	/** The folders offered to a new import (the page of M7 reads it). */
	suggestions: authedProcedure
		.output(TakeoutSuggestions)
		.query(({ ctx }) => takeoutOf(ctx).suggestions()),

	createFolder: authedProcedure
		.input(TakeoutCreateFolderInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await takeoutOf(ctx).createFolder(input);
			audit(ctx, "create-folder");
			return ok;
		}),

	setFolders: criticalProcedure
		.input(TakeoutSetFoldersInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			await takeoutOf(ctx).setFolders(input);
			audit(ctx, "folders");
			return ok;
		}),

	survey: authedProcedure.output(ItemJob).mutation(async ({ ctx }) => {
		const started = await takeoutOf(ctx).survey();
		audit(ctx, "survey");
		return started;
	}),

	import: authedProcedure.output(ItemJob).mutation(async ({ ctx }) => {
		const started = await takeoutOf(ctx).import();
		audit(ctx, "import");
		return started;
	}),

	/**
	 * Move neod's copy to another folder (docs/google-photos-import.md). The preview changes nothing; starting and the undo ask for the
	 * second factor again. The Takeout itself is the owner's and is never moved.
	 */
	move: router({
		preview: authedProcedure
			.input(TakeoutMoveInput)
			.output(TakeoutMovePreview)
			.query(({ ctx, input }) => moverOf(ctx).preview(input)),

		start: criticalProcedure
			.input(TakeoutMoveInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await moverOf(ctx).start(input);
				audit(ctx, "move");
				return started;
			}),

		undo: criticalProcedure.output(Ok).mutation(async ({ ctx }) => {
			await moverOf(ctx).undo();
			audit(ctx, "move-undo");
			return ok;
		}),

		state: authedProcedure.output(TakeoutMoveState).query(({ ctx }) => {
			requirePanelSession(ctx);
			return (
				ctx.services.takeout?.move?.state() ?? {
					jobId: null,
					phase: null,
					error: null,
					undo: null,
				}
			);
		}),
	}),

	/** The report again, from the index and the iCloud archive as they are now. */
	audit: authedProcedure.output(ItemJob).mutation(async ({ ctx }) => {
		const started = await takeoutOf(ctx).audit();
		audit(ctx, "audit");
		return started;
	}),

	/** The report: tiles and lists hold names from the owner's folder, so only a panel session reads them. */
	report: router({
		tiles: authedProcedure
			.output(TakeoutReportTiles.nullable())
			.query(({ ctx }) => takeoutOf(ctx).reportTiles()),
		rows: authedProcedure
			.input(TakeoutReportRowsInput)
			.output(TakeoutReportPage)
			.query(({ ctx, input }) => takeoutOf(ctx).reportRows(input)),
	}),

	/**
	 * The repair (spec 9). The preview's rows hold names: the panel's only. Applying and taking back write into the iCloud archive
	 * and into Immich, so they ask for the second factor again; the audit trail holds counts and ids, no name.
	 */
	repair: router({
		plan: authedProcedure
			.input(TakeoutPlanMakeInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await takeoutOf(ctx).plan(input);
				auditWith(ctx, "plan", { options: input.options ?? null });
				return started;
			}),
		rows: authedProcedure
			.input(TakeoutPlanRowsInput)
			.output(TakeoutPlanPage)
			.query(({ ctx, input }) => takeoutOf(ctx).planRows(input)),
		start: criticalProcedure
			.input(TakeoutApplyInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await takeoutOf(ctx).apply(input);
				auditWith(ctx, "apply", {
					planId: input.planId,
					applyId: started.applyId,
					first20: input.first20,
				});
				return { jobId: started.jobId };
			}),
		/** The Immich servers of this host the repair could talk to when the iCloud item has none (D14). */
		immichTargets: authedProcedure
			.output(z.array(ICloudImmichTarget))
			.query(({ ctx }) => takeoutOf(ctx).immichTargets()),
		/** The key goes to the vault: it is in no reply, no log and no audit line. */
		immichConnect: criticalProcedure
			.input(TakeoutImmichConnectInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await takeoutOf(ctx).immichConnect(input);
				auditWith(ctx, "immich.connect", {
					container: input.container,
					port: input.port,
				});
				return ok;
			}),
		immichDisconnect: criticalProcedure.output(Ok).mutation(async ({ ctx }) => {
			await takeoutOf(ctx).immichDisconnect();
			auditWith(ctx, "immich.disconnect", {});
			return ok;
		}),
		recheck: criticalProcedure
			.input(TakeoutRecheckInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await takeoutOf(ctx).recheck(input);
				auditWith(ctx, "recheck", { applyId: input.applyId });
				return started;
			}),
		undo: criticalProcedure
			.input(TakeoutUndoInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await takeoutOf(ctx).undo(input);
				auditWith(ctx, "undo", {
					applyId: input.applyId,
					withoutImmich: input.withoutImmich,
					close: input.close,
				});
				return started;
			}),
	}),

	/**
	 * Exact duplicates (spec 10). The counts hold no name (an API token may read them); the groups do (the panel's only). Looking in
	 * Immich only reads; stacking and taking a stacking run apart change Immich, so they ask for the second factor again. Nothing here
	 * deletes an asset or a file.
	 */
	duplicates: router({
		counts: authedProcedure.output(TakeoutDuplicates).query(({ ctx }) => {
			const service = ctx.services.takeout;
			return (
				service?.duplicates() ?? {
					builtAt: null,
					scopes: {
						takeout: { groups: 0, extra: 0 },
						icloud: { groups: 0, extra: 0 },
						across: { groups: 0, extra: 0 },
					},
					immich: null,
					runs: [],
					connected: false,
					immichProject: null,
				}
			);
		}),
		groups: authedProcedure
			.input(TakeoutDuplicateGroupsInput)
			.output(TakeoutDuplicatePage)
			.query(({ ctx, input }) => takeoutOf(ctx).duplicateGroups(input)),
		check: authedProcedure.output(ItemJob).mutation(async ({ ctx }) => {
			const started = await takeoutOf(ctx).duplicatesCheck();
			audit(ctx, "duplicates.check");
			return started;
		}),
		stack: criticalProcedure
			.input(TakeoutStackInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await takeoutOf(ctx).duplicatesStack(input);
				auditWith(ctx, "duplicates.stack", {
					runId: started.runId,
					builtAt: input.builtAt,
				});
				return { jobId: started.jobId };
			}),
		unstack: criticalProcedure
			.input(TakeoutUnstackInput)
			.output(ItemJob)
			.mutation(async ({ ctx, input }) => {
				const started = await takeoutOf(ctx).duplicatesUnstack(input);
				auditWith(ctx, "duplicates.unstack", { runId: input.runId });
				return started;
			}),
	}),

	stop: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
		await takeoutOf(ctx).stop();
		audit(ctx, "stop");
		return ok;
	}),

	/** The parts of the last survey, with their names. */
	parts: authedProcedure
		.output(TakeoutSurvey.nullable())
		.query(({ ctx }) => takeoutOf(ctx).parts()),
});

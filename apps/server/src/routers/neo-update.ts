import {
	NeoApplyInput,
	NeoError,
	NeoRollbackInput,
	NeoRunLog,
	NeoRunLogInput,
	NeoUpdateRun,
	NeoUpdateState,
	NeoUpdateSummary,
	NeoUploadBeginInput,
	NeoUploadBeginResult,
	NeoUploadFinishInput,
	NeoUploadIdInput,
	NeoUploadStatus,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import type { NeoUpdateService, Who } from "../updates/service.js";
import { Ok } from "./stub.js";

/**
 * The update service, or UNAVAILABLE when the `updates` feature (Settings > Updates) is off. Without the feature the service is
 * not even created (app.ts), so the upload route, the reconcile and the sweep timers are not there either.
 */
function updatesOf(ctx: Context): NeoUpdateService {
	if (!ctx.deps.config.features.includes("updates"))
		throw new NeoError("UNAVAILABLE", "This feature is not enabled");
	const service = ctx.services.neoUpdate;
	if (!service) throw new NeoError("UNAVAILABLE", "Updates are not available");
	return service;
}

const whoOf = (ctx: Context): Who => ({
	...auditActor(ctx),
	ip: ctx.ip,
});

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

/**
 * Settings > Updates > neo (spec 4.7): upload a release tarball with its SHA-256, check it, apply it (root installer in its own
 * unit), roll back. The chunks of the upload go through `PUT /upload/neo-update/<id>`, not tRPC. Everything that starts a
 * run needs a signed-in session; every mutation is audited by the service or here.
 */
export const neoUpdateRouter = router({
	/** The running version, the releases kept, a pending upload, the active run and the last result. */
	get: authedProcedure
		.output(NeoUpdateState)
		.query(({ ctx }) => updatesOf(ctx).state()),

	history: authedProcedure
		.output(z.array(NeoUpdateRun))
		.query(({ ctx }) => updatesOf(ctx).history()),

	/** The last lines of the installer's log of the newest run (secrets redacted). */
	log: authedProcedure
		.input(NeoRunLogInput)
		.output(NeoRunLog)
		.query(({ ctx, input }) => updatesOf(ctx).log(input.id)),

	upload: router({
		begin: authedProcedure
			.input(NeoUploadBeginInput)
			.output(NeoUploadBeginResult)
			.mutation(async ({ ctx, input }) => {
				const service = updatesOf(ctx);
				if (!service.enabled)
					throw new NeoError(
						"UNAVAILABLE",
						"neod cannot update itself on this host",
					);
				const result = await service.uploadStore.begin(input);
				audit(ctx, "neo.update.upload begin", input.fileName);
				return result;
			}),

		status: authedProcedure
			.input(NeoUploadIdInput)
			.output(NeoUploadStatus)
			.query(({ ctx, input }) =>
				updatesOf(ctx).uploadStore.status(input.uploadId),
			),

		/** Checks the SHA-256 the owner gave and reads the archive; the answer is the preview shown before applying. */
		finish: authedProcedure
			.input(NeoUploadFinishInput)
			.output(NeoUpdateSummary)
			.mutation(async ({ ctx, input }) => {
				const summary = await updatesOf(ctx).uploadStore.finish(
					input.uploadId,
					input.sums,
				);
				audit(ctx, "neo.update.upload checked", summary.version);
				return summary;
			}),
	}),

	/** Throws away the upload in progress or the release that waits for the owner's go. */
	discard: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
		await updatesOf(ctx).discard(whoOf(ctx));
		return { ok: true as const };
	}),

	/** The owner's go: signed-in session and the version typed. Returns at once; the page follows the run with `get`. */
	install: authedProcedure
		.input(NeoApplyInput)
		.output(NeoUpdateRun)
		.mutation(({ ctx, input }) =>
			updatesOf(ctx).apply(input.confirm, whoOf(ctx)),
		),

	rollback: authedProcedure
		.input(NeoRollbackInput)
		.output(NeoUpdateRun)
		.mutation(({ ctx, input }) =>
			updatesOf(ctx).rollback(input.confirm, input.restoreDatabase, whoOf(ctx)),
		),
});

import {
	NeoApplyInput,
	NeoAutoCheckInput,
	NeoChannelInput,
	NeoError,
	NeoRollbackInput,
	NeoRunLog,
	NeoRunLogInput,
	NeoUpdateCheck,
	NeoUpdateInput,
	NeoUpdateRun,
	NeoUpdateState,
	NeoUpdateSummary,
	NeoUploadBeginInput,
	NeoUploadBeginResult,
	NeoUploadFinishInput,
	NeoUploadIdInput,
	NeoUploadStatus,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, requirePanelSession, router } from "../trpc.js";
import {
	CheckTooSoon,
	type NeoUpdateService,
	type Who,
} from "../updates/service.js";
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
 * Settings > Updates > neo (spec 3.7): look at the signed release feed, "Update now" on a build it offered, or upload a build with
 * its manifest and signature; roll back. The root helper checks every build again before it unpacks anything. The chunks of the upload go through `PUT /upload/neo-update/<id>`, not tRPC. Everything that starts a
 * run (`update`, `install`, `rollback`) and the settings (`setChannel`, `setAutoCheck`) need the panel's own session, never an API
 * token or an Assistant run; every mutation is audited by the service or here.
 */
export const neoUpdateRouter = router({
	/** The running version, the releases kept, a pending upload, the active run and the last result. */
	get: authedProcedure
		.output(NeoUpdateState)
		.query(({ ctx }) => updatesOf(ctx).state()),

	/** A look at the feed now (at most once a minute). */
	check: authedProcedure
		.output(NeoUpdateCheck.nullable())
		.mutation(async ({ ctx }) => {
			const service = updatesOf(ctx);
			try {
				return await service.check();
			} catch (error) {
				if (error instanceof CheckTooSoon)
					throw new TRPCError({
						code: "TOO_MANY_REQUESTS",
						message: error.message,
					});
				throw error;
			}
		}),

	setAutoCheck: authedProcedure
		.input(NeoAutoCheckInput)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			updatesOf(ctx).setAutoCheck(input.autoCheck, whoOf(ctx));
			return { ok: true as const };
		}),

	/** The channel changes what is offered and which key may sign it: the panel's own session only, audited. */
	setChannel: authedProcedure
		.input(NeoChannelInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			requirePanelSession(ctx);
			await updatesOf(ctx).setChannel(input.channel, whoOf(ctx));
			return { ok: true as const };
		}),

	/** "Update now": the build the last check offered. Panel session only: no API token and no Assistant run. */
	update: authedProcedure
		.input(NeoUpdateInput)
		.output(NeoUpdateRun)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			return updatesOf(ctx).update(input.version, whoOf(ctx));
		}),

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

		/**
		 * Checks the signed manifest and signature that come with the upload (the keys this host trusts, the hash of the file, the
		 * version rules) and reads the archive; the answer is the preview shown before applying. There is no unsigned upload.
		 */
		finish: authedProcedure
			.input(NeoUploadFinishInput)
			.output(NeoUpdateSummary)
			.mutation(async ({ ctx, input }) => {
				const summary = await updatesOf(ctx).uploadStore.finish(
					input.uploadId,
					input.manifest,
					input.signature,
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

	/** The owner's go: the panel's session and the version typed. Returns at once; the page follows the run with `get`. */
	install: authedProcedure
		.input(NeoApplyInput)
		.output(NeoUpdateRun)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			return updatesOf(ctx).apply(input.confirm, whoOf(ctx));
		}),

	/** Back to the release the last update left, with the database copy when it is needed: the panel's session and the version typed. */
	rollback: authedProcedure
		.input(NeoRollbackInput)
		.output(NeoUpdateRun)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			return updatesOf(ctx).rollback(
				input.confirm,
				input.restoreDatabase,
				whoOf(ctx),
			);
		}),
});

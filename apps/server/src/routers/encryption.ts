import { EncryptionStatus, JobId, NeoError } from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import { pinnedImageOnlyOutdated } from "../preboot-host/guard.js";
import { NOT_CONFIGURED } from "../preboot-host/service.js";
import { authedProcedure, criticalStep, router } from "../trpc.js";

// Preboot disk encryption in Settings > Sign-in security (docs/encrypted-state.md). The status is shown to the owner's browser session only: an
// API token (the MCP tools) never reads it or rebuilds anything. The status holds facts and flags, never a key or a password.

const PANEL_ONLY = "The encryption status is shown in the panel.";

const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", PANEL_ONLY);
	return next();
});

export const encryptionRouter = router({
	/** Whether this host encrypts its system disk at boot, with the device, the unlock environment per kernel and the state of a running pass. */
	status: panelOnly
		.output(
			// and the kernels whose image is held back only because it is outdated (guard.ts): the card does not call those incomplete
			EncryptionStatus.extend({ outdatedKernels: z.array(z.string()) }),
		)
		.query(async ({ ctx }) => {
			const s = await (ctx.services.preboot?.status() ?? NOT_CONFIGURED);
			const outdatedKernels = s.initramfs
				.map((c) => c.kernel)
				.filter((k) => pinnedImageOnlyOutdated(k, s.initramfs));
			return { ...s, outdatedKernels };
		}),

	/**
	 * "Rebuild now": starts the job that runs `neo-preboot refresh --now` through the root helper. Critical (it rewrites the files that
	 * decide whether the host comes back after a reboot). One at a time.
	 */
	refresh: panelOnly
		.use(criticalStep)
		.output(z.object({ jobId: JobId }))
		.mutation(async ({ ctx }) => {
			const host = ctx.services.preboot;
			if (!host?.enabled)
				throw new NeoError("NOT_FOUND", "This host does not encrypt at boot");
			if (
				ctx.services.jobs.list({ active: true, kind: "preboot.refresh" })
					.length > 0
			)
				throw new NeoError(
					"CONFLICT",
					"The unlock environment is being rebuilt already",
				);
			const job = await ctx.services.jobs.start("preboot.refresh", {});
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "encryption.refresh",
				target: "unlock environment",
				ip: ctx.ip,
			});
			return { jobId: job.id as JobId };
		}),
});

import {
	ChecklistChange,
	ChecklistState,
	DockerRetentionSettings,
	EnvFileView,
	NeoError,
	PriceSetting,
	ResetApplyInput,
	ResetPreview,
	ResetResult,
} from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import {
	readActivityPrice,
	writeActivityPrice,
} from "../settings/activity-price.js";
import { changeChecklist, readChecklist } from "../settings/checklist.js";
import {
	readDockerRetention,
	writeDockerRetention,
} from "../settings/docker-retention.js";
import { readEnvFile } from "../settings/env-file.js";
import { applyReset, previewReset } from "../settings/reset-run.js";
import { authedProcedure, requirePanelSession, router } from "../trpc.js";
import { featureOn } from "./machines.js";

/**
 * Settings > Docker. Plain values only (counts and days): no secret is read or written here, so no login rule applies.
 * Every change is audited. Refused (UNAVAILABLE, like the other feature-gated routers) when `docker` is off.
 */
export const settingsRouter = router({
	/** "Finish setting up": what the owner skipped, and whether the list is hidden. "Run setup again" clears both. */
	checklist: router({
		get: authedProcedure
			.output(ChecklistState)
			.query(({ ctx }) => readChecklist(ctx.deps.db)),
		set: authedProcedure
			.input(ChecklistChange)
			.output(ChecklistState)
			.mutation(({ ctx, input }) => {
				const next = changeChecklist(ctx.deps.db, input, ctx.deps.clock());
				const [what, target] =
					"skip" in input
						? ["skip", input.skip]
						: "unskip" in input
							? ["unskip", input.unskip]
							: ["hide" in input ? "hide" : "restart", undefined];
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: `settings.checklist.${what}`,
					...(target ? { target } : {}),
					ip: ctx.ip,
				});
				return next;
			}),
	}),

	/** Settings > Advanced > Reset settings (`settings/reset.ts`): settings only, never data. */
	reset: router({
		preview: authedProcedure
			.output(ResetPreview)
			.query(({ ctx }) => previewReset(ctx)),
		run: authedProcedure
			.input(ResetApplyInput)
			.output(ResetResult)
			.mutation(({ ctx, input }) => applyReset(ctx, input)),
	}),

	/**
	 * Settings > Advanced: `neo.env`, read only. The panel's owner only, and only where Settings is full (`BEYOND_LOOKING`).
	 * Values are hidden by a list of harmless keys (`settings/env-file.ts`).
	 */
	env: router({
		get: authedProcedure.output(EnvFileView).query(({ ctx }) => {
			requirePanelSession(ctx);
			const { envFile, runningEnv } = ctx.deps.config;
			if (!envFile)
				throw new NeoError(
					"UNAVAILABLE",
					"There is no neo.env file on this server.",
				);
			return readEnvFile(envFile, runningEnv ?? process.env);
		}),
	}),

	docker: router({
		get: authedProcedure.output(DockerRetentionSettings).query(({ ctx }) => {
			featureOn(ctx, "docker");
			return readDockerRetention(ctx.deps.db);
		}),
		set: authedProcedure
			.input(DockerRetentionSettings)
			.output(DockerRetentionSettings)
			.mutation(({ ctx, input }) => {
				featureOn(ctx, "docker");
				const next = writeDockerRetention(ctx.deps.db, input, ctx.deps.clock());
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "settings.docker.set",
					target: `${next.deployCount} deploys, ${next.deployDays} days, ${next.revisionsKept} revisions`,
					ip: ctx.ip,
				});
				return next;
			}),
	}),

	/**
	 * Settings > System: the electricity price the Hardware tab turns its energy total into a cost with (CPU package only, not the
	 * machine at the wall). The price is money, so a change needs a signed-in session like the other writes here that
	 * change what the owner relies on; a read does not. Audited; refused when `activity` is off.
	 */
	activity: router({
		price: router({
			get: authedProcedure.output(PriceSetting).query(({ ctx }) => {
				featureOn(ctx, "activity");
				return readActivityPrice(ctx.deps.db);
			}),
			set: authedProcedure
				.input(PriceSetting)
				.output(PriceSetting)
				.mutation(({ ctx, input }) => {
					featureOn(ctx, "activity");
					const next = writeActivityPrice(ctx.deps.db, input, ctx.deps.clock());
					writeAudit(ctx.deps.db, ctx.deps.clock(), {
						...auditActor(ctx),
						action: "settings.activity.price.set",
						target: next
							? `${next.perKwh} ${next.currency} per kWh`
							: "removed",
						ip: ctx.ip,
					});
					return next;
				}),
		}),
	}),
});

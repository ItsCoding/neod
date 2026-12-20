import {
	NeoError,
	SpeedtestHistory,
	SpeedtestRange,
	SpeedtestRun,
	SpeedtestSettings,
	SpeedtestState,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";

/** With the feature off the whole router does not exist as far as the caller can tell. */
function serviceOf(ctx: Context) {
	const parts = ctx.services.speedtest;
	if (!ctx.deps.config.features.includes("activity") || !parts)
		throw new NeoError("NOT_FOUND", "Not found");
	return parts.service;
}

/** `speedtest.<action>`: the run id or the interval only, never anything a run measured. */
const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: `speedtest.${action}`,
		target,
		ip: ctx.ip,
	});

export const speedtestRouter = router({
	state: authedProcedure
		.output(SpeedtestState)
		.query(({ ctx }) => serviceOf(ctx).state()),

	/** The newest run with numbers (`ok` or `partial`), with its points. */
	latest: authedProcedure
		.output(SpeedtestRun.nullable())
		.query(({ ctx }) => serviceOf(ctx).latest()),

	history: authedProcedure
		.input(z.object({ range: SpeedtestRange }))
		.output(SpeedtestHistory)
		.query(({ ctx, input }) => serviceOf(ctx).history(input.range)),

	get: authedProcedure
		.input(z.object({ id: z.string().min(1).max(40) }))
		.output(SpeedtestRun)
		.query(({ ctx, input }) => {
			const run = serviceOf(ctx).get(input.id);
			if (!run) throw new NeoError("NOT_FOUND", "No such test");
			return run;
		}),

	/** Starts a manual run (or returns the one that is going); at least a minute between manual starts. */
	run: authedProcedure
		.output(z.object({ runId: z.string() }))
		.mutation(({ ctx }) => {
			const { runId, started } = serviceOf(ctx).runNow();
			// joining a run that a schedule or another session started is not a start of this user's
			if (started) audit(ctx, "run", runId);
			return { runId };
		}),

	settings: router({
		get: authedProcedure
			.output(SpeedtestSettings)
			.query(({ ctx }) => serviceOf(ctx).settings()),
		set: authedProcedure
			.input(SpeedtestSettings)
			.output(SpeedtestSettings)
			.mutation(({ ctx, input }) => {
				const next = serviceOf(ctx).setSettings(input);
				audit(ctx, "settings.set", String(next.intervalMinutes ?? "off"));
				return next;
			}),
	}),
});

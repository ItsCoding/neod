import {
	ChangelogEstimate,
	ChangelogGetInput,
	ChangelogGroupView,
	ChangelogReport,
	ChangelogRunInput,
	ChangelogSchedule,
	ChangelogStatusView,
	JobView,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Changelogs } from "../changelogs/service.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { featureOn } from "./machines.js";

/** The changelog service, or UNAVAILABLE when Maintenance is not there (the `updates` feature is off). */
function changelogsOf(ctx: Context): Changelogs {
	featureOn(ctx, "updates");
	const service = ctx.services.maintenance?.changelogs;
	if (!service)
		throw new NeoError("UNAVAILABLE", "Changelog reports are not available");
	return service;
}

/**
 * The changelog reports of the Maintenance app (`maintenance.changelogs`, spec 7 and 9). Reading is for anyone signed in. Starting
 * a run spends money, so it needs a signed-in session, and so does changing the schedule (it decides when money is spent).
 */
export const changelogsRouter = router({
	/** The key, the model, the schedule and the month's cost: what the tab shows above its list. */
	status: authedProcedure
		.output(ChangelogStatusView)
		.query(({ ctx }) => changelogsOf(ctx).status()),

	/** The groups with waiting updates, each with the report that covers its current update set. */
	groups: authedProcedure
		.output(z.array(ChangelogGroupView))
		.query(({ ctx }) => changelogsOf(ctx).groups()),

	list: authedProcedure
		.output(z.array(ChangelogReport))
		.query(({ ctx }) => changelogsOf(ctx).list()),

	get: authedProcedure
		.input(ChangelogGetInput)
		.output(ChangelogReport)
		.query(({ ctx, input }) => {
			const report = changelogsOf(ctx).get(input.id);
			if (!report) throw new NeoError("NOT_FOUND", "No such report");
			return report;
		}),

	/** About what a run would cost: the collected text and the model's prices; nothing is called. */
	estimate: authedProcedure
		.input(ChangelogRunInput)
		.output(ChangelogEstimate)
		.query(({ ctx, input }) => changelogsOf(ctx).estimate(input.groups)),

	/** Starts the run (a job, one at a time). The audit row has what it was expected to cost. */
	run: authedProcedure
		.input(ChangelogRunInput)
		.output(JobView)
		.mutation(async ({ ctx, input }) => {
			const changelogs = changelogsOf(ctx);
			if (!changelogs.available())
				throw new NeoError("UNAVAILABLE", "Set up the Assistant's API key");
			if (input.groups !== "pending") {
				const known = await changelogs.groups();
				if (
					!input.groups.some((want) =>
						known.some((g) => g.kind === want.kind && g.ref === want.ref),
					)
				)
					throw new NeoError("NOT_FOUND", "Nothing is waiting for that target");
			}
			const estimate = await changelogs.estimate(input.groups);
			const job = await changelogs.runNow(input.groups);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "maintenance.changelog.run",
				target:
					input.groups === "pending"
						? "pending"
						: `${input.groups.length} group(s)`,
				ip: ctx.ip,
				detail: {
					job: job.id,
					groups: estimate.groups,
					estimateMicros: estimate.micros,
					model: estimate.model,
				},
			});
			return job;
		}),

	schedule: router({
		get: authedProcedure
			.output(ChangelogSchedule)
			.query(({ ctx }) => changelogsOf(ctx).schedule.get()),
		set: authedProcedure
			.input(ChangelogSchedule)
			.output(ChangelogSchedule)
			.mutation(({ ctx, input }) => {
				const saved = changelogsOf(ctx).schedule.set(input);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "maintenance.changelog.schedule",
					target: "changelogs",
					ip: ctx.ip,
					detail: { ...saved },
				});
				return saved;
			}),
	}),
});

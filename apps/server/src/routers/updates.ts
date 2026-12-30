import {
	AptRebootInput,
	AptRun,
	AptRunDetail,
	AptRunInput,
	AptStatusView,
	AptUpgradeInput,
	NeoError,
	RebootImpact,
} from "@neo/shared";
import { z } from "zod";
import { actorName, auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, criticalStep, router } from "../trpc.js";
import { featureOn } from "./machines.js";
import { orderPower, powerFree } from "./ops/common.js";
import { Ok } from "./stub.js";

function aptOf(ctx: Context) {
	featureOn(ctx, "updates");
	const apt = ctx.services.updates?.apt;
	if (!apt) throw new NeoError("UNAVAILABLE", "Updates are not enabled");
	return apt;
}

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

export const updatesRouter = router({
	apt: router({
		status: authedProcedure
			.output(AptStatusView)
			.query(({ ctx }) => aptOf(ctx).status()),

		/** `apt-get update` and the list of upgradable packages: it changes no package, so it needs only a session. */
		check: authedProcedure.output(AptRun).mutation(async ({ ctx }) => {
			const run = await aptOf(ctx).check(actorName(ctx));
			audit(ctx, "updates.apt.check", run.id);
			return run;
		}),

		/** Installs what the last check listed. Needs a signed-in session; packages that restart workloads need the acknowledgement. */
		upgrade: authedProcedure
			.input(AptUpgradeInput)
			.output(AptRun)
			.mutation(async ({ ctx, input }) => {
				const run = await aptOf(ctx).upgrade(actorName(ctx), input);
				audit(
					ctx,
					input.acknowledgeWorkloads
						? "updates.apt.upgrade+workloads"
						: "updates.apt.upgrade",
					run.id,
				);
				return run;
			}),

		runs: authedProcedure
			.output(z.array(AptRun))
			.query(({ ctx }) => aptOf(ctx).runs()),

		run: authedProcedure
			.input(AptRunInput)
			.output(AptRunDetail)
			.query(({ ctx, input }) => aptOf(ctx).run(input.id)),

		/** What a reboot stops, for the confirmation dialog. */
		rebootImpact: authedProcedure
			.output(RebootImpact)
			.query(({ ctx }) => aptOf(ctx).rebootImpact()),

		/** Reboots the host. The audit row is written first: neo does not survive the call. */
		reboot: authedProcedure
			.input(AptRebootInput)
			.use(async ({ ctx, next }) => {
				await powerFree(ctx, "local", "reboot");
				return next();
			})
			.use(criticalStep)
			.output(Ok)
			.mutation(async ({ ctx }) => {
				const apt = aptOf(ctx);
				audit(ctx, "updates.apt.reboot", "host");
				try {
					await orderPower(ctx, "local", "reboot", () => apt.reboot());
				} catch (error) {
					audit(ctx, "updates.apt.reboot.failed", "host");
					throw error;
				}
				return { ok: true as const };
			}),
	}),
});

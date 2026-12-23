import {
	HwBoxInput,
	HwCheckInput,
	HwCompare,
	HwCompareInput,
	HwDrive,
	HwHistoryInput,
	HwPlan,
	HwProgress,
	HwRun,
	HwRunIdInput,
	HwStartInput,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { HwcheckService } from "../hwcheck/service.js";
import { authedProcedure, criticalProcedure, router } from "../trpc.js";

// The hardware check of a box (second box, phase 2, milestone 4). Reading, planning and cancelling need the Settings app; starting
// takes the critical confirmation because it writes a lot to the disk, loads the processor and may install packages as root. The
// service does the work; the screens come in milestone 5.

const serviceOf = (ctx: Context): HwcheckService => {
	const hwcheck = ctx.services?.hwcheck;
	if (!hwcheck)
		throw new NeoError(
			"UNAVAILABLE",
			"The hardware check is not available on this host",
		);
	return hwcheck;
};

const audit = (
	ctx: Context,
	action: string,
	target: string,
	detail?: Record<string, unknown>,
): void => {
	const who = auditActor(ctx);
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		actor: who.actor,
		action,
		target,
		ip: ctx.ip,
		detail: { ...who.detail, ...detail },
	});
};

export const hwcheckRouter = router({
	/** What a check would do and write on a box, which packages it would install, and why it cannot start now. Changes nothing. */
	prepare: authedProcedure
		.input(HwCheckInput)
		.output(HwPlan)
		.query(({ ctx, input }) => serviceOf(ctx).prepare(input)),

	/** Starts a check. The packages are installed only when `installPackages` is true (the owner saw them in the plan). */
	start: criticalProcedure
		.input(HwStartInput)
		.output(HwRun)
		.mutation(async ({ ctx, input }) => {
			const service = serviceOf(ctx);
			const run = await service.start(input, auditActor(ctx).actor);
			audit(ctx, "hwcheck.start", run.boxName, {
				id: run.id,
				box: input.box,
				parts: input.parts,
				disk: input.disk,
				installPackages: input.installPackages,
			});
			return run;
		}),

	/** The live progress of the check on a box, or null when none runs. */
	status: authedProcedure
		.input(HwBoxInput)
		.output(HwProgress.nullable())
		.query(({ ctx, input }) => serviceOf(ctx).status(input.box)),

	cancel: authedProcedure.input(HwBoxInput).mutation(async ({ ctx, input }) => {
		await serviceOf(ctx).cancel(input.box);
		audit(ctx, "hwcheck.cancel", input.box);
	}),

	history: authedProcedure
		.input(HwHistoryInput.optional())
		.output(z.array(HwRun))
		.query(({ ctx, input }) => serviceOf(ctx).history(input ?? {})),

	get: authedProcedure
		.input(HwRunIdInput)
		.output(HwRun)
		.query(({ ctx, input }) => serviceOf(ctx).get(input.id)),

	compare: authedProcedure
		.input(HwCompareInput)
		.output(HwCompare)
		.query(({ ctx, input }) => serviceOf(ctx).compare(input.a, input.b)),

	/** The drives of a box as SMART says now (stands alone: the Disk app uses it later). */
	smartRead: authedProcedure
		.input(HwBoxInput)
		.output(z.array(HwDrive))
		.query(({ ctx, input }) => serviceOf(ctx).smart(input.box)),
});

import {
	PowerImpact,
	PowerImpactInput,
	PowerRun,
	PowerStartInput,
	PowerStatus,
} from "@neo/shared";
import { z } from "zod";
import { criticalStep, router } from "../../trpc.js";
import { opsOf, ownerProcedure, whoOf } from "./common.js";

const RunInput = z.strictObject({ id: z.uuid() });

export const powerRouter = router({
	/** What a restart or a switch-off would do now, what has to be ticked, and what is in its way. */
	impact: ownerProcedure
		.input(PowerImpactInput)
		.output(PowerImpact)
		.query(({ ctx, input }) =>
			opsOf(ctx).power.impact(input.box, input.action, whoOf(ctx)),
		),

	status: ownerProcedure
		.output(PowerStatus)
		.query(({ ctx }) => opsOf(ctx).power.status(whoOf(ctx).sees)),

	/** Password or passkey on every network. What can be refused is refused before it is asked for, and looked at again after. */
	start: ownerProcedure
		.input(PowerStartInput)
		.use(async ({ ctx, input, next }) => {
			await opsOf(ctx).power.check(input, whoOf(ctx));
			return next();
		})
		.use(criticalStep)
		.output(PowerRun)
		.mutation(({ ctx, input }) => opsOf(ctx).power.start(input, whoOf(ctx))),

	cancel: ownerProcedure
		.input(RunInput)
		.output(PowerStatus)
		.mutation(({ ctx, input }) => {
			const { power } = opsOf(ctx);
			power.cancel(input.id);
			return power.status(whoOf(ctx).sees);
		}),

	/** Does not wait for the machines any longer. */
	force: ownerProcedure
		.input(RunInput)
		.output(PowerStatus)
		.mutation(({ ctx, input }) => {
			const { power } = opsOf(ctx);
			power.forceMachines(input.id, whoOf(ctx));
			return power.status(whoOf(ctx).sees);
		}),

	/** After a cancelled or interrupted run: the machines it stopped. */
	startAgain: ownerProcedure
		.input(RunInput)
		.output(PowerRun)
		.mutation(({ ctx, input }) =>
			opsOf(ctx).power.startMachines(input.id, whoOf(ctx)),
		),
});

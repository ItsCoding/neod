import {
	OpsBoxInput,
	OpsRestart,
	OpsServiceList,
	OpsServiceRestartInput,
} from "@neo/shared";
import { z } from "zod";
import { messageOf } from "../../message-of.js";
import { router } from "../../trpc.js";
import { audit, opsOf, ownerProcedure } from "./common.js";

export const servicesRouter = router({
	list: ownerProcedure
		.input(OpsBoxInput)
		.output(OpsServiceList)
		.query(({ ctx, input }) => opsOf(ctx).services.list(input.box)),

	restart: ownerProcedure
		.input(OpsServiceRestartInput)
		.output(OpsRestart)
		.mutation(async ({ ctx, input }) => {
			const write = (detail: Record<string, unknown>) =>
				audit(ctx, "ops.service.restart", input.service, detail, input.box);
			try {
				const restart = await opsOf(ctx).services.restart(
					input.box,
					input.service,
				);
				write({});
				return restart;
			} catch (error) {
				write({ failed: messageOf(error).slice(0, 300) });
				throw error;
			}
		}),

	/** How a restart went; the page asks until it is over. */
	restartResult: ownerProcedure
		.input(z.strictObject({ id: z.uuid() }))
		.output(OpsRestart)
		.query(({ ctx, input }) => opsOf(ctx).services.result(input.id)),
});

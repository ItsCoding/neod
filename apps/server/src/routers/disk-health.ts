import {
	DriveHealthList,
	DriveHealthView,
	DriveKeyInput,
	DriveRatingInput,
	DriveValues,
	NeoError,
} from "@neo/shared";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";

const healthOf = (ctx: Context) => {
	const health = ctx.services.driveHealth;
	if (!health) throw new NeoError("NOT_FOUND", "Not found");
	return health;
};

/**
 * `disk.health`: the health of the drives of every box (Disk > Drives). The page names a drive by box and key; nothing else of it
 * reaches the helper. Nothing here changes a drive. A typed rating writes an audit row.
 */
export const driveHealthRouter = router({
	list: authedProcedure
		.output(DriveHealthList)
		.query(({ ctx }) => healthOf(ctx).list()),

	/** "All values from the drive". */
	values: authedProcedure
		.input(DriveKeyInput)
		.output(DriveValues)
		.query(({ ctx, input }) => healthOf(ctx).values(input.box, input.key)),

	/** "Check now": at most once a minute per drive; a sleeping disk is not woken. */
	check: authedProcedure
		.input(DriveKeyInput)
		.output(DriveHealthView)
		.mutation(({ ctx, input }) => healthOf(ctx).check(input.box, input.key)),

	setRating: authedProcedure
		.input(DriveRatingInput)
		.output(DriveHealthView)
		.mutation(({ ctx, input }) => {
			const view = healthOf(ctx).setRating(
				input.box,
				input.key,
				input.ratingTb,
			);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "disk.health.rating",
				target: `${input.box}/${input.key}`,
				ip: ctx.ip,
				detail: { ratingTb: input.ratingTb },
			});
			return view;
		}),
});

import { KeyRotate, KeyRotated, NeoError, OwnerDetails } from "@neo/shared";
import { PASS_KEY_TAIL_MS } from "../app-login/keys.js";
import { ownerDetails, setOwnerDetails } from "../app-login/owner.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import {
	authedProcedure,
	criticalStep,
	requirePanelSession,
	router,
} from "../trpc.js";

// Sign in to apps, what is not about one address (`appLogin.*`): the owner as apps see them, and the key of the signed pass.

const appLoginProcedure = authedProcedure.use(({ ctx, next }) => {
	if (!ctx.deps.config.features.includes("app-login"))
		throw new NeoError(
			"UNAVAILABLE",
			"Sign-in with neod is not switched on (the feature app-login)",
		);
	return next();
});

/** A change: the owner at the panel, with the password. No program makes one. */
const ownerChange = appLoginProcedure
	.use(({ ctx, next }) => {
		requirePanelSession(ctx);
		return next();
	})
	.use(criticalStep);

function detailsOf(db: Db): OwnerDetails {
	const details = ownerDetails(db);
	if (!details) throw new NeoError("NOT_FOUND", "There is no owner yet");
	return details;
}

export const appLoginRouter = router({
	owner: router({
		get: appLoginProcedure
			.output(OwnerDetails)
			.query(({ ctx }) => detailsOf(ctx.deps.db)),

		set: ownerChange
			.input(OwnerDetails)
			.output(OwnerDetails)
			.mutation(({ ctx, input }) => {
				setOwnerDetails(ctx.deps.db, ctx.deps.clock(), input, {
					actor: auditActor(ctx).actor,
					ip: ctx.ip,
				});
				return detailsOf(ctx.deps.db);
			}),
	}),

	key: router({
		/** A new key for the pass, listed at once: it signs after the overlap, or now with `immediately`. */
		rotate: ownerChange
			.input(KeyRotate)
			.output(KeyRotated)
			.mutation(async ({ ctx, input }) => {
				const keys = ctx.services.passKeys;
				if (!keys)
					throw new NeoError(
						"UNAVAILABLE",
						"neod signs no pass on this server",
					);
				const made = await keys.rotate(input.immediately);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "app-login.key.rotated",
					ip: ctx.ip,
					detail: { kid: made.kid, immediately: input.immediately },
				});
				return {
					signsFrom: made.signsFrom,
					...(keys.retiring() !== null && {
						oldLeaves: made.signsFrom + PASS_KEY_TAIL_MS,
					}),
				};
			}),
	}),
});

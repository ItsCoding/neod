import { NETWORKS, NeoError, PASSKEY_ONLY_NEEDS_PASSKEY } from "@neo/shared";
import { z } from "zod";
import { levelsOn } from "../access/enforce.js";
import { networkOf } from "../access/network.js";
import {
	hadCodeCells,
	type Policy,
	readPolicy,
	saveGuard,
	validatePolicy,
	writePolicy,
} from "../access/policy.js";
import { auditActor } from "../auth/audit.js";
import {
	authedProcedure,
	consumeConfirmation,
	router,
	shellTransport,
} from "../trpc.js";

export const accessRouter = router({
	/** Always open: the network this session is on and what each app allows there. The desktop is built from it. */
	mine: authedProcedure.query(({ ctx }) => ({
		network: ctx.network,
		ip: ctx.ip,
		levels: levelsOn(ctx.deps.db, ctx.network),
		totpEnrolled: ctx.deps.auth.totp.enabled(),
		/** False: a shell is refused over this connection (plain HTTP), so the page asks nothing that needs one. */
		shellTransport: shellTransport(ctx),
	})),

	/** The stored policy (or the preset) and the network of this request. */
	policy: authedProcedure.query(({ ctx }) => ({
		policy: readPolicy(ctx.deps.db),
		/** The stored policy still has cells at the former `code` level (they read as `full`): Settings says so once. */
		hadCodeCells: hadCodeCells(ctx.deps.db),
		network: ctx.network,
		totpEnrolled: ctx.deps.auth.totp.enabled(),
		lanCidr: ctx.services.access?.lanCidr() ?? null,
	})),

	/**
	 * Saves the whole policy and the sign-in rules. A critical call (password and code, once: `consumeConfirmation`, after the
	 * checks, so a refused save does not burn it); the saving network may not lock itself out.
	 */
	save: authedProcedure
		.input(
			z.object({
				policy: z.custom<Policy>(
					(value) => typeof value === "object" && value !== null,
				),
			}),
		)
		.mutation(({ ctx, input }) => {
			const next = validatePolicy(input.policy);
			if (!next)
				throw new NeoError(
					"INVALID",
					"That is not a valid policy: every app needs a level on every network, the LAN's Settings must stay Full, the sign-in rules must be in range and extra LAN ranges must be valid networks.",
				);
			const refusal = saveGuard(
				next,
				ctx.network,
				// Where the saver would be once the extra LAN ranges are the new ones.
				(extraLan) =>
					networkOf({
						ip: ctx.ip,
						ingress: ctx.ingress === "tunnel" ? "tunnel" : "main",
						lanCidr: ctx.services.access?.lanCidr() ?? null,
						extraLan,
					}),
			);
			if (refusal) throw new NeoError("FORBIDDEN", refusal);
			// Turning Passkey only on needs a passkey that works (D6). Only a cell that is newly on counts: a stored cell that went
			// inert (the last passkey was removed, the base domain changed) must not block an unrelated save. Checked before the
			// confirmation is spent, like the guard above.
			const stored = readPolicy(ctx.deps.db);
			const newlyOn = NETWORKS.filter(
				(n) => next.signin[n].passkeyOnly && !stored.signin[n].passkeyOnly,
			);
			if (newlyOn.length > 0 && ctx.deps.auth.passkeys.countWorking() === 0)
				throw new NeoError("FORBIDDEN", PASSKEY_ONLY_NEEDS_PASSKEY);
			// The confirmation is spent here, after the input and the lock-out guard passed: a refused save leaves it for the next try.
			// Nothing awaits between this and `writePolicy`, so two saves cannot share one confirmation.
			consumeConfirmation(ctx);
			writePolicy(
				ctx.deps.db,
				next,
				auditActor(ctx).actor ?? "owner",
				ctx.deps.clock(),
				{ ip: ctx.ip },
			);
			// The extra LAN ranges count from the next request on.
			ctx.services.access?.reloadPolicy();
			return { policy: next };
		}),
});

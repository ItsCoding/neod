import { NETWORKS, NeoError, PASSKEY_ONLY_NEEDS_PASSKEY } from "@neo/shared";
import { z } from "zod";
import { levelsOn } from "../access/enforce.js";
import { networkOf } from "../access/network.js";
import {
	assertUnchanged,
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
import { changes } from "./changes.js";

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

	/** Always open: a mark of the stored policy now, and again after each change; the page then reads `mine` again. */
	watch: authedProcedure.subscription(({ ctx, signal }) => {
		const follow = ctx.services.follow;
		return changes(
			ctx,
			signal,
			(notify) => follow?.watch(notify) ?? (() => {}),
			() => [{ revision: follow?.revision() ?? "" }],
		);
	}),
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
				/** The policy the caller's changes were made on, as `access.policy` gave it. Every save names it. */
				base: z
					.custom<Policy>(
						(value) => typeof value === "object" && value !== null,
					)
					.optional(),
			}),
		)
		.mutation(({ ctx, input }) => {
			// A page that was opened before this server was updated sends none: its own error text is all it can show.
			if (!input.base)
				throw new NeoError("INVALID", "Reload this page, then save.");
			const next = validatePolicy(input.policy);
			const base = validatePolicy(input.base);
			if (!next || !base)
				throw new NeoError(
					"INVALID",
					"That is not a valid policy: every app needs a level on every network, the LAN's Settings must stay Full, the sign-in rules must be in range and extra LAN ranges must be valid networks.",
				);
			// A save made on a policy that is no longer the stored one cannot be made: said before any password is asked. A
			// confirmation already given was for the old list of changes, so it is used up and the new list is confirmed again.
			const stored = readPolicy(ctx.deps.db);
			try {
				assertUnchanged(stored, base);
			} catch (conflict) {
				try {
					consumeConfirmation(ctx);
				} catch {
					// none was given
				}
				throw conflict;
			}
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
			// A save that newly puts Passkey only into force on a network needs a passkey that works (D6). A stored cell that went
			// inert (the last passkey was removed, the base domain changed) must not block an unrelated save. Checked before the
			// confirmation is spent, like the guard above.
			const newlyOn = NETWORKS.filter(
				(n) =>
					next.signin[n].passkeyOnly &&
					(!stored.signin[n].passkeyOnly ||
						(next.signin[n].allowed && !stored.signin[n].allowed)),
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
				{ ip: ctx.ip, base },
			);
			// The extra LAN ranges count from the next request on.
			ctx.services.access?.reloadPolicy();
			return { policy: next };
		}),
});

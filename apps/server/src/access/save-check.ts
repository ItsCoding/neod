// Whether a new access policy may be stored from the request at hand: the check of Access by network's Save, and of a reset
// that puts the table back.

import { NETWORKS, PASSKEY_ONLY_NEEDS_PASSKEY } from "@neo/shared";
import type { Context } from "../context.js";
import { networkOf } from "./network.js";
import { type Policy, saveGuard } from "./policy.js";

/** The sentence of the refusal, or null. */
export function policyRefusal(
	ctx: Pick<Context, "network" | "ip" | "ingress" | "services" | "deps">,
	next: Policy,
	stored: Policy,
): string | null {
	const lockedOut = saveGuard(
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
	if (lockedOut) return lockedOut;
	// A save that newly puts Passkey only into force on a network needs a passkey that works (D6). A stored cell that went
	// inert (the last passkey was removed, the base domain changed) must not block an unrelated save.
	const newlyOn = NETWORKS.filter(
		(n) =>
			next.signin[n].passkeyOnly &&
			(!stored.signin[n].passkeyOnly ||
				(next.signin[n].allowed && !stored.signin[n].allowed)),
	);
	if (newlyOn.length > 0 && ctx.deps.auth.passkeys.countWorking() === 0)
		return PASSKEY_ONLY_NEEDS_PASSKEY;
	return null;
}

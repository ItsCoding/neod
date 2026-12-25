import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { appPerson } from "../../db/schema.js";
import { createGuestPasskeys } from "../guest-passkeys.js";
import type { OidcClients } from "./clients.js";
import type { PublicPasskeys } from "./internal-api.js";

// The passkeys that sign people in from outside: those of guests (made at home, on the same base domain) and those the
// owner made for this in the panel. The ceremony is checked here, in neod: the public part only passes it on.

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** How many sign-ins may be waiting for their passkey; then the oldest goes. */
export const CHALLENGES_MAX = 500;

export function createPublicPasskeys(
	db: Db,
	deps: {
		now: () => number;
		/** The base domain, or null without names. */
		rpId: () => string | null;
		/** `https://<the public name>`, or null while there is none: the one origin a ceremony runs from. */
		origin: () => string | null;
		clients: OidcClients;
		/** Told of every sign-in that was refused, with nothing about it. */
		refused?: () => void;
	},
): PublicPasskeys {
	const keys = createGuestPasskeys(db, {
		now: deps.now,
		rpId: deps.rpId,
		origin: deps.origin,
		kinds: ["owner", "guest"],
	});
	/** One challenge per sign-in under way, oldest first. */
	const open = new Map<string, { challenge: string; until: number }>();

	const verify: PublicPasskeys["verify"] = async ({
		interaction,
		client,
		response,
	}) => {
		const asked = open.get(interaction);
		// once, whatever comes of it
		open.delete(interaction);
		if (!asked || deps.now() >= asked.until) return { reason: "passkey" };
		const signed = await keys.signIn(
			asked.challenge,
			response as unknown as Parameters<typeof keys.signIn>[1],
			"internet",
		);
		if (!signed) return { reason: "passkey" };
		const person = db
			.select({ state: appPerson.state, email: appPerson.email })
			.from(appPerson)
			.where(eq(appPerson.id, signed.personId))
			.get();
		if (person?.state !== "active") return { reason: "off" };
		if (!person.email) return { reason: "no-email" };
		if (!deps.clients.mayUse(signed.personId, client))
			return { reason: "no-access" };
		return { sub: signed.personId };
	};

	return {
		async options(interaction) {
			const options = await keys.signInOptions();
			open.delete(interaction);
			for (const [id] of open) {
				if (open.size < CHALLENGES_MAX) break;
				open.delete(id);
			}
			open.set(interaction, {
				challenge: options.challenge,
				until: deps.now() + CHALLENGE_TTL_MS,
			});
			return options;
		},

		async verify(input) {
			const outcome = await verify(input);
			if ("reason" in outcome) deps.refused?.();
			return outcome;
		},
	};
}

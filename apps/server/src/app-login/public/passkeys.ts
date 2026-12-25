import {
	networkOf,
	type PasskeyRefusal,
	roomFor,
	stillRuns,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import { appPasskey, appPerson } from "../../db/schema.js";
import { createGuestPasskeys } from "../guest-passkeys.js";
import type { OidcClients } from "./clients.js";
import type { PublicPasskeys } from "./internal-api.js";
import type { SignInLog } from "./log.js";

// The passkeys that sign people in from outside: those of guests (made at home, on the same base domain) and those the
// owner made for this in the panel. The ceremony is checked here, in neod: the public part only passes it on.

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** How many sign-ins may be waiting for their passkey, in all and of one network. */
export const CHALLENGES_MAX = 500;
export const CHALLENGES_PER_NETWORK = 50;
/** A network that holds more than this gives up its oldest to one that holds less, when all are taken. */
const CHALLENGES_QUIET = 10;

const owner = (db: Db) =>
	db
		.select({ id: appPerson.id, restoredAt: appPerson.restoredAt })
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get();

/**
 * When neod was restored and the owner has not yet confirmed their passkeys for outside: those made before then do not
 * work, as guests are off until they are switched on. Null: nothing waits.
 */
export const ownerRestoredAt = (db: Db): number | null =>
	owner(db)?.restoredAt ?? null;

/** The owner has looked through their passkeys for outside: all of them work again. */
export function confirmOwnerPasskeys(
	db: Db,
	now: number,
	by: { actor?: string; ip?: string; detail?: Record<string, unknown> },
): void {
	const found = owner(db);
	if (found?.restoredAt == null) return;
	db.$client.transaction(() => {
		db.update(appPerson)
			.set({ restoredAt: null, updatedAt: now })
			.where(eq(appPerson.id, found.id))
			.run();
		writeAudit(db, now, {
			...by,
			action: "signin.passkeys.confirmed",
			target: found.id,
		});
	})();
}

/** No room for one more sign-in of this network. */
export class ChallengesFull extends Error {
	override name = "ChallengesFull";
}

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
		log?: SignInLog;
	},
): PublicPasskeys {
	const keys = createGuestPasskeys(db, {
		now: deps.now,
		rpId: deps.rpId,
		origin: deps.origin,
		kinds: ["owner", "guest"],
	});
	/** One challenge per sign-in under way, oldest first. */
	const open = new Map<
		string,
		{ challenge: string; until: number; network: string }
	>();

	const verify: PublicPasskeys["verify"] = async ({
		interaction,
		client,
		response,
		ip,
	}) => {
		const asked = open.get(interaction);
		// once, whatever comes of it
		open.delete(interaction);
		const signed =
			asked && stillRuns(asked.until, deps.now(), CHALLENGE_TTL_MS)
				? await keys.signIn(
						asked.challenge,
						response as unknown as Parameters<typeof keys.signIn>[1],
						"internet",
					)
				: null;
		const no = (reason: PasskeyRefusal["reason"]) => {
			deps.log?.refused({ sub: signed?.personId, client, ip, reason });
			return { reason };
		};
		if (!signed) return no("passkey");
		const person = db
			.select({
				state: appPerson.state,
				email: appPerson.email,
				kind: appPerson.kind,
				restoredAt: appPerson.restoredAt,
			})
			.from(appPerson)
			.where(eq(appPerson.id, signed.personId))
			.get();
		if (person?.state !== "active") return no("off");
		if (person.kind === "owner" && person.restoredAt !== null) {
			const made = db
				.select({ at: appPasskey.createdAt })
				.from(appPasskey)
				.where(eq(appPasskey.id, signed.passkeyId))
				.get();
			if (!made || made.at <= person.restoredAt) return no("off");
		}
		if (!person.email) return no("no-email");
		if (!deps.clients.mayUse(signed.personId, client)) return no("no-access");
		deps.log?.passkey({
			sub: signed.personId,
			client,
			ip,
			passkeyId: signed.passkeyId,
		});
		return { sub: signed.personId };
	};

	return {
		async options(interaction, ip) {
			const options = await keys.signInOptions();
			const now = deps.now();
			open.delete(interaction);
			for (const [id, asked] of open)
				if (!stillRuns(asked.until, now, CHALLENGE_TTL_MS)) open.delete(id);
			const network = networkOf(ip);
			const room = roomFor(
				[...open].map(([id, asked]) => [id, asked.network] as const),
				network,
				{
					max: CHALLENGES_MAX,
					perNetwork: CHALLENGES_PER_NETWORK,
					quiet: CHALLENGES_QUIET,
				},
			);
			if (room === "no") throw new ChallengesFull();
			if (room !== "yes") open.delete(room.drop);
			open.set(interaction, {
				challenge: options.challenge,
				until: now + CHALLENGE_TTL_MS,
				network,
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

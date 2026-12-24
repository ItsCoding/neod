import { randomBytes, randomUUID } from "node:crypto";
import {
	NeoError,
	type Network,
	PASSKEY_TIMEOUT_MS,
	PasskeyName,
	type PersonState,
	PROJECT,
} from "@neo/shared";
import {
	type AuthenticationResponseJSON,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	type PublicKeyCredentialCreationOptionsJSON,
	type PublicKeyCredentialRequestOptionsJSON,
	type RegistrationResponseJSON,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { COSEALG } from "@simplewebauthn/server/helpers";
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { appInvite, appPasskey, appPerson } from "../db/schema.js";
import type { By } from "./guests.js";

// The passkeys of guests. A table of their own (`app_passkey`): nothing here reads the owner's `passkey`, and the owner's
// sign-in reads nothing here. The challenges are kept by whoever asks (the sign-in host), one per ceremony.

export const MAX_GUEST_PASSKEYS = 5;

const ALGORITHMS = [COSEALG.ES256, COSEALG.EdDSA, COSEALG.RS256];

export interface GuestPasskeys {
	registrationOptions(
		personId: string,
	): Promise<PublicKeyCredentialCreationOptionsJSON>;
	/** One transaction: the invitation still open, the passkey stored, the link used up, the guest active. */
	register(
		inviteId: string,
		name: string,
		challenge: string,
		response: RegistrationResponseJSON,
	): Promise<{ personId: string; passkeyId: string }>;
	/** Names no credential: the browser offers what it holds for this domain. */
	signInOptions(): Promise<PublicKeyCredentialRequestOptionsJSON>;
	/** Null: not a passkey of a guest, or the answer does not hold. */
	signIn(
		challenge: string,
		response: AuthenticationResponseJSON,
		network: Network,
	): Promise<{
		personId: string;
		passkeyId: string;
		state: PersonState;
	} | null>;
	remove(
		personId: string,
		passkeyId: string,
		by: By,
		options: { keepOne: boolean },
	): void;
	list(personId: string): Array<{
		id: string;
		name: string;
		createdAt: number;
		lastUsedAt: number | null;
		lastUsedNetwork: Network | null;
	}>;
}

const CLOSED = "This link no longer works. Ask for a new one.";
const FAILED = "The passkey was not accepted.";

export function createGuestPasskeys(
	db: Db,
	deps: {
		now: () => number;
		/** The base domain, or null without names. */
		rpId: () => string | null;
		/** `https://<the sign-in host>`: the one origin a ceremony runs from. */
		origin: () => string | null;
	},
): GuestPasskeys {
	const where = () => {
		const rpId = deps.rpId();
		const origin = deps.origin();
		if (rpId === null || origin === null)
			throw new NeoError("UNAVAILABLE", "Passkeys are not set up here.");
		return { rpId, origin };
	};

	const guest = (personId: string) =>
		db
			.select()
			.from(appPerson)
			.where(and(eq(appPerson.id, personId), eq(appPerson.kind, "guest")))
			.get();

	const mayRegister = (personId: string) => {
		const row = guest(personId);
		if (row?.state !== "invited" && row?.state !== "active")
			throw new NeoError("FORBIDDEN", CLOSED);
		return row;
	};

	const of = (personId: string) =>
		db
			.select()
			.from(appPasskey)
			.where(eq(appPasskey.personId, personId))
			.orderBy(asc(appPasskey.createdAt), sql`rowid`)
			.all();

	const room = (personId: string) => {
		if (of(personId).length >= MAX_GUEST_PASSKEYS)
			throw new NeoError(
				"FORBIDDEN",
				`There are ${MAX_GUEST_PASSKEYS} passkeys here already: remove one first.`,
			);
	};

	return {
		async registrationOptions(personId) {
			const { rpId } = where();
			const row = mayRegister(personId);
			let handle = row.userHandle;
			if (!handle) {
				handle = randomBytes(32).toString("base64url");
				db.update(appPerson)
					.set({ userHandle: handle })
					.where(eq(appPerson.id, personId))
					.run();
			}
			return generateRegistrationOptions({
				rpName: PROJECT.name,
				rpID: rpId,
				userName: row.email ?? row.shortName,
				userDisplayName: row.displayName || row.shortName,
				userID: Buffer.from(handle, "base64url"),
				attestationType: "none",
				excludeCredentials: of(personId)
					.filter((key) => key.rpId === rpId)
					.map((key) => ({ id: key.credentialId })),
				authenticatorSelection: {
					residentKey: "required",
					userVerification: "required",
				},
				supportedAlgorithmIDs: ALGORITHMS,
				timeout: PASSKEY_TIMEOUT_MS,
			});
		},

		async register(inviteId, name, challenge, response) {
			const { rpId, origin } = where();
			const parsed = PasskeyName.safeParse(name);
			if (!parsed.success)
				throw new NeoError("INVALID", "A name is 1 to 60 characters.");
			let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
			try {
				verified = await verifyRegistrationResponse({
					response,
					expectedChallenge: challenge,
					expectedOrigin: origin,
					expectedRPID: rpId,
					requireUserVerification: true,
					supportedAlgorithmIDs: ALGORITHMS,
				});
			} catch {
				throw new NeoError("FORBIDDEN", FAILED);
			}
			if (!verified.verified) throw new NeoError("FORBIDDEN", FAILED);
			const { credential } = verified.registrationInfo;
			// Everything is asked again here, after the await: the link, the person, the room.
			return db.$client.transaction(() => {
				const now = deps.now();
				const invite = db
					.select()
					.from(appInvite)
					.where(eq(appInvite.id, inviteId))
					.get();
				if (!invite || invite.usedAt !== null || now >= invite.expiresAt)
					throw new NeoError("FORBIDDEN", CLOSED);
				const { personId } = invite;
				const person = mayRegister(personId);
				room(personId);
				const taken = db
					.select({ id: appPasskey.id })
					.from(appPasskey)
					.where(eq(appPasskey.credentialId, credential.id))
					.get();
				if (taken)
					throw new NeoError("CONFLICT", "This passkey is in use already.");
				const passkeyId = randomUUID();
				db.insert(appPasskey)
					.values({
						id: passkeyId,
						personId,
						credentialId: credential.id,
						publicKey: Buffer.from(credential.publicKey),
						counter: credential.counter,
						transports: credential.transports ?? null,
						rpId,
						name: parsed.data,
						createdAt: now,
					})
					.run();
				db.update(appInvite)
					.set({ usedAt: now })
					.where(and(eq(appInvite.id, inviteId), isNull(appInvite.usedAt)))
					.run();
				if (person.state === "invited")
					db.update(appPerson)
						.set({ state: "active", updatedAt: now })
						.where(eq(appPerson.id, personId))
						.run();
				return { personId, passkeyId };
			})();
		},

		async signInOptions() {
			const { rpId } = where();
			return generateAuthenticationOptions({
				rpID: rpId,
				allowCredentials: [],
				userVerification: "required",
				timeout: PASSKEY_TIMEOUT_MS,
			});
		},

		async signIn(challenge, response, network) {
			const { rpId, origin } = where();
			const found = db
				.select({ key: appPasskey, handle: appPerson.userHandle })
				.from(appPasskey)
				.innerJoin(
					appPerson,
					and(
						eq(appPerson.id, appPasskey.personId),
						eq(appPerson.kind, "guest"),
					),
				)
				.where(
					and(
						eq(appPasskey.credentialId, String(response?.id)),
						eq(appPasskey.rpId, rpId),
					),
				)
				.get();
			if (!found) return null;
			const { key } = found;
			const handle = response.response.userHandle;
			if (handle !== undefined && handle !== "" && handle !== found.handle)
				return null;
			let verified: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
			try {
				// Counter 0 on purpose: the counter is judged below, against what is stored at the time of the write.
				verified = await verifyAuthenticationResponse({
					response,
					expectedChallenge: challenge,
					expectedOrigin: origin,
					expectedRPID: rpId,
					credential: {
						id: key.credentialId,
						publicKey: new Uint8Array(key.publicKey),
						counter: 0,
					},
					requireUserVerification: true,
				});
			} catch {
				return null;
			}
			if (!verified.verified) return null;
			const counter = verified.authenticationInfo.newCounter;
			return db.$client.transaction(() => {
				const now = deps.now();
				// a counter that was ever above 0 has to advance; the check and the write are one statement
				const { changes } = db
					.update(appPasskey)
					.set({ counter, lastUsedAt: now, lastUsedNetwork: network })
					.where(
						and(
							eq(appPasskey.id, key.id),
							or(eq(appPasskey.counter, 0), lt(appPasskey.counter, counter)),
						),
					)
					.run();
				const state = guest(key.personId)?.state;
				if (state === undefined) return null;
				if (changes === 0) {
					// no row left is a passkey removed meanwhile, not a counter that went back
					if (of(key.personId).some((k) => k.id === key.id))
						writeAudit(db, now, {
							action: "guest.passkey.counter",
							target: key.personId,
							detail: { passkey: key.id },
						});
					return null;
				}
				return { personId: key.personId, passkeyId: key.id, state };
			})();
		},

		remove(personId, passkeyId, by, { keepOne }) {
			db.$client.transaction(() => {
				const keys = guest(personId) ? of(personId) : [];
				if (!keys.some((key) => key.id === passkeyId))
					throw new NeoError("NOT_FOUND", "There is no such passkey.");
				if (keepOne && keys.length <= 1)
					throw new NeoError(
						"FORBIDDEN",
						"This is the only passkey: it stays, or nothing could sign in.",
					);
				// its sessions and their grants go with the row
				db.delete(appPasskey)
					.where(
						and(
							eq(appPasskey.id, passkeyId),
							eq(appPasskey.personId, personId),
						),
					)
					.run();
				writeAudit(db, deps.now(), {
					action: "guest.passkey.removed",
					target: personId,
					...(by.actor === undefined ? {} : { actor: by.actor }),
					...(by.ip === undefined ? {} : { ip: by.ip }),
					detail: { ...by.detail, passkey: passkeyId },
				});
			})();
		},

		list(personId) {
			if (!guest(personId)) return [];
			return of(personId).map((key) => ({
				id: key.id,
				name: key.name,
				createdAt: key.createdAt,
				lastUsedAt: key.lastUsedAt,
				lastUsedNetwork: key.lastUsedNetwork,
			}));
		},
	};
}

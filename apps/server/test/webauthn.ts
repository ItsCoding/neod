// A software authenticator for the server's tests (docs/superpowers/specs/2026-12-13-passkeys-design.md, section 14). It makes the
// responses a browser would send for `navigator.credentials.create()` / `.get()`: an EC P-256 key from `node:crypto`, a `none`
// attestation and assertions signed with ECDSA-SHA256. It has a tiny CBOR encoder of its own, so no package beyond the library
// under test is needed. The tests call the real `@simplewebauthn/server` with what it makes.
import {
	createHash,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";
import type {
	AuthenticationResponseJSON,
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
	RegistrationResponseJSON,
} from "@simplewebauthn/server";

// ---- CBOR: unsigned and negative integers, byte and text strings, arrays and maps ----

export type Cbor =
	| number
	| string
	| Uint8Array
	| Cbor[]
	| Map<Cbor, Cbor>
	| { [key: string]: Cbor };

function head(major: number, n: number): Buffer {
	if (n < 24) return Buffer.from([(major << 5) | n]);
	if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
	if (n < 0x10000) {
		const b = Buffer.alloc(3);
		b[0] = (major << 5) | 25;
		b.writeUInt16BE(n, 1);
		return b;
	}
	const b = Buffer.alloc(5);
	b[0] = (major << 5) | 26;
	b.writeUInt32BE(n, 1);
	return b;
}

export function cbor(value: Cbor): Buffer {
	if (typeof value === "number") {
		return value >= 0 ? head(0, value) : head(1, -1 - value);
	}
	if (typeof value === "string") {
		const text = Buffer.from(value, "utf8");
		return Buffer.concat([head(3, text.length), text]);
	}
	if (value instanceof Uint8Array) {
		return Buffer.concat([head(2, value.length), value]);
	}
	if (Array.isArray(value)) {
		return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
	}
	const entries: [Cbor, Cbor][] =
		value instanceof Map ? [...value] : Object.entries(value);
	return Buffer.concat([
		head(5, entries.length),
		...entries.flatMap(([k, v]) => [cbor(k), cbor(v)]),
	]);
}

// ---- the authenticator ----

const sha256 = (data: Buffer | string) =>
	createHash("sha256").update(data).digest();
const b64u = (data: Buffer | Uint8Array) =>
	Buffer.from(data).toString("base64url");

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;

interface CommonOpts {
	/** The page's origin, written into `clientDataJSON` (a response from another page carries that page's origin). */
	origin: string;
	/** Whether the user was verified (flag UV). Default true. */
	uv?: boolean;
	/** Overrides the RP ID the authenticator hashes (default: the options'). */
	rpId?: string;
	/** A backup-eligible, backed-up credential (a synced passkey): sets the BE and BS flags. Default false. */
	backedUp?: boolean;
	/** Overrides the `challenge` written into `clientDataJSON` (default: the options'). */
	challenge?: string;
}

export interface SoftAuthenticator {
	/** The id of its one credential, base64url. */
	credentialId: string;
	register(
		options: PublicKeyCredentialCreationOptionsJSON,
		opts: CommonOpts,
	): RegistrationResponseJSON;
	assert(
		options: PublicKeyCredentialRequestOptionsJSON,
		opts: CommonOpts & {
			/** The signature counter to report. Default 0. */
			counter?: number;
			/** The user handle; default is the `user.id` of the registration, `null` leaves it out. */
			userHandle?: string | null;
			/** Answers for another credential id (an unknown credential). */
			credentialId?: string;
			/** Breaks the signature. */
			badSignature?: boolean;
		},
	): AuthenticationResponseJSON;
}

export function createSoftAuthenticator(): SoftAuthenticator {
	const { publicKey, privateKey } = generateKeyPairSync("ec", {
		namedCurve: "P-256",
	}) as { publicKey: KeyObject; privateKey: KeyObject };
	const jwk = publicKey.export({ format: "jwk" });
	const x = Buffer.from(jwk.x as string, "base64url");
	const y = Buffer.from(jwk.y as string, "base64url");
	const cose = cbor(
		new Map<Cbor, Cbor>([
			[1, 2],
			[3, -7],
			[-1, 1],
			[-2, x],
			[-3, y],
		]),
	);
	const credId = randomBytes(32);
	let registeredUserId: string | undefined;

	const authData = (
		rpId: string,
		flags: number,
		counter: number,
		attested?: Buffer,
	) => {
		const counterBytes = Buffer.alloc(4);
		counterBytes.writeUInt32BE(counter, 0);
		return Buffer.concat([
			sha256(rpId),
			Buffer.from([flags]),
			counterBytes,
			...(attested ? [attested] : []),
		]);
	};
	const flagsOf = (o: CommonOpts, extra = 0) =>
		FLAG_UP |
		(o.uv === false ? 0 : FLAG_UV) |
		(o.backedUp ? FLAG_BE | FLAG_BS : 0) |
		extra;
	const clientData = (
		type: "webauthn.create" | "webauthn.get",
		challenge: string,
		origin: string,
	) =>
		Buffer.from(
			JSON.stringify({ type, challenge, origin, crossOrigin: false }),
			"utf8",
		);

	return {
		credentialId: b64u(credId),

		register(options, o) {
			registeredUserId = options.user.id;
			const idLength = Buffer.alloc(2);
			idLength.writeUInt16BE(credId.length, 0);
			const attested = Buffer.concat([
				Buffer.alloc(16),
				idLength,
				credId,
				cose,
			]);
			const data = authData(
				o.rpId ?? options.rp.id ?? "",
				flagsOf(o, FLAG_AT),
				0,
				attested,
			);
			const attestationObject = cbor({
				fmt: "none",
				attStmt: {},
				authData: data,
			});
			return {
				id: b64u(credId),
				rawId: b64u(credId),
				type: "public-key",
				authenticatorAttachment: "platform",
				clientExtensionResults: {},
				response: {
					clientDataJSON: b64u(
						clientData(
							"webauthn.create",
							o.challenge ?? options.challenge,
							o.origin,
						),
					),
					attestationObject: b64u(attestationObject),
					transports: ["internal"],
					publicKeyAlgorithm: -7,
				},
			};
		},

		assert(options, o) {
			const json = clientData(
				"webauthn.get",
				o.challenge ?? options.challenge,
				o.origin,
			);
			const data = authData(
				o.rpId ?? options.rpId ?? "",
				flagsOf(o),
				o.counter ?? 0,
			);
			const signature = sign(
				"sha256",
				Buffer.concat([data, sha256(json)]),
				privateKey,
			);
			if (o.badSignature) signature.fill(0x01, signature.length - 4);
			const id = o.credentialId ?? b64u(credId);
			const handle =
				o.userHandle === undefined
					? registeredUserId
					: (o.userHandle ?? undefined);
			return {
				id,
				rawId: id,
				type: "public-key",
				authenticatorAttachment: "platform",
				clientExtensionResults: {},
				response: {
					clientDataJSON: b64u(json),
					authenticatorData: b64u(data),
					signature: b64u(signature),
					...(handle !== undefined && { userHandle: handle }),
				},
			};
		},
	};
}

import {
	createPrivateKey,
	createPublicKey,
	type KeyObject,
	type webcrypto,
} from "node:crypto";
import { NeoError, type SshKeyType } from "@neo/shared";
import { encodeEd25519, fingerprintOf, sshString } from "../secrets/sshkey.js";

/** `node:crypto` no longer exports the type (@types/node 26). */
type JsonWebKey = webcrypto.JsonWebKey;

const OPENSSH_MAGIC = "openssh-key-v1\0";
const OPENSSH_BLOCK =
	/-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/;
const CONVERT_HINT =
	"Passphrase-protected OpenSSH keys are not supported: convert it first with `ssh-keygen -p -m PKCS8 -f <key>` and import the result";

/** Error text never includes the key, the passphrase or the library's own message. */
const invalid = (message: string) => new NeoError("INVALID", message);
const notAKey = () =>
	invalid("This is not a private key in OpenSSH or PKCS8/PEM format");

const ECDSA = {
	"ecdsa-sha2-nistp256": { id: "nistp256", crv: "P-256", size: 32 },
	"ecdsa-sha2-nistp384": { id: "nistp384", crv: "P-384", size: 48 },
	"ecdsa-sha2-nistp521": { id: "nistp521", crv: "P-521", size: 66 },
} as const;
const NAMED_CURVE = {
	prime256v1: "ecdsa-sha2-nistp256",
	secp384r1: "ecdsa-sha2-nistp384",
	secp521r1: "ecdsa-sha2-nistp521",
} as const;

class Reader {
	#at = 0;
	constructor(private readonly data: Buffer) {}

	take(length: number): Buffer {
		if (length > this.data.length - this.#at) throw notAKey();
		const out = this.data.subarray(this.#at, this.#at + length);
		this.#at += length;
		return out;
	}

	uint32(): number {
		return this.take(4).readUInt32BE();
	}

	bytes(): Buffer {
		return this.take(this.uint32());
	}

	string(): string {
		return this.bytes().toString("utf8");
	}

	/** An SSH `mpint` as plain big-endian bytes (no sign byte). */
	mpint(): Buffer {
		const bytes = this.bytes();
		return bytes[0] === 0 ? bytes.subarray(1) : bytes;
	}
}

const b64u = (bytes: Buffer) => bytes.toString("base64url");
const toBig = (bytes: Buffer) => BigInt(`0x${bytes.toString("hex") || "0"}`);
const fromBig = (value: bigint) => {
	const hex = value.toString(16);
	return Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
};

/** An SSH `mpint`: big-endian, a leading zero when the high bit is set. */
function mpint(bytes: Buffer): Buffer {
	let start = 0;
	while (start < bytes.length - 1 && bytes[start] === 0) start++;
	const trimmed = bytes.subarray(start);
	const body =
		((trimmed[0] ?? 0) & 0x80) !== 0
			? Buffer.concat([Buffer.from([0]), trimmed])
			: trimmed;
	return sshString(body);
}

function openSshJwk(reader: Reader): { jwk: JsonWebKey; comment: string } {
	const type = reader.string();
	if (type === "ssh-ed25519") {
		const x = reader.bytes();
		const d = reader.bytes().subarray(0, 32);
		return {
			jwk: { kty: "OKP", crv: "Ed25519", x: b64u(x), d: b64u(d) },
			comment: reader.string(),
		};
	}
	if (type === "ssh-rsa") {
		const n = reader.mpint();
		const e = reader.mpint();
		const d = reader.mpint();
		const qi = reader.mpint();
		const p = reader.mpint();
		const q = reader.mpint();
		const dv = toBig(d);
		return {
			jwk: {
				kty: "RSA",
				n: b64u(n),
				e: b64u(e),
				d: b64u(d),
				p: b64u(p),
				q: b64u(q),
				dp: b64u(fromBig(dv % (toBig(p) - 1n))),
				dq: b64u(fromBig(dv % (toBig(q) - 1n))),
				qi: b64u(qi),
			},
			comment: reader.string(),
		};
	}
	const curve = ECDSA[type as keyof typeof ECDSA];
	if (!curve)
		throw invalid(
			`Key type ${JSON.stringify(type.slice(0, 40))} is not supported`,
		);
	if (reader.string() !== curve.id) throw notAKey();
	const point = reader.bytes();
	if (point[0] !== 4 || point.length !== 1 + 2 * curve.size) throw notAKey();
	const d = reader.mpint();
	return {
		jwk: {
			kty: "EC",
			crv: curve.crv,
			x: b64u(point.subarray(1, 1 + curve.size)),
			y: b64u(point.subarray(1 + curve.size)),
			d: b64u(Buffer.concat([Buffer.alloc(curve.size - d.length), d])),
		},
		comment: reader.string(),
	};
}

function parseOpenSsh(block: string): { key: KeyObject; comment: string } {
	const body = Buffer.from(block.replace(/\s+/g, ""), "base64");
	const reader = new Reader(body);
	if (reader.take(OPENSSH_MAGIC.length).toString("latin1") !== OPENSSH_MAGIC) {
		throw notAKey();
	}
	const cipher = reader.string();
	const kdf = reader.string();
	reader.bytes(); // KDF options
	// The KDF is bcrypt_pbkdf, which node:crypto does not have.
	if (cipher !== "none" || kdf !== "none") throw invalid(CONVERT_HINT);
	if (reader.uint32() !== 1)
		throw invalid("Only files with one key are supported");
	reader.bytes(); // public blob: derived again from the private half
	const section = new Reader(reader.bytes());
	const check1 = section.uint32();
	if (check1 !== section.uint32()) throw notAKey();
	try {
		const { jwk, comment } = openSshJwk(section);
		return { key: createPrivateKey({ key: jwk, format: "jwk" }), comment };
	} catch (error) {
		// Our own refusals keep their message; anything else (nonsense numbers, a rejected JWK) is a damaged file.
		throw error instanceof NeoError ? error : notAKey();
	}
}

/**
 * Reads an OpenSSH (unencrypted) or PEM (PKCS8, PKCS1, SEC1; encrypted ones with `passphrase`) private key.
 * `comment` is the file's own comment, empty for PEM. Errors say what is wrong, never echo the input.
 */
export function parsePrivateKey(
	text: string,
	passphrase?: string,
): { key: KeyObject; comment: string } {
	const openssh = OPENSSH_BLOCK.exec(text);
	if (openssh) return parseOpenSsh(openssh[1] as string);
	if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw notAKey();
	try {
		return {
			key: createPrivateKey({
				key: text.trim(),
				format: "pem",
				...(passphrase ? { passphrase } : {}),
			}),
			comment: "",
		};
	} catch (error) {
		if ((error as { code?: string }).code === "ERR_MISSING_PASSPHRASE") {
			throw invalid("This key is passphrase-protected: enter its passphrase");
		}
		throw invalid(
			passphrase
				? "Wrong passphrase, or the key is damaged"
				: "This is not a private key in OpenSSH or PKCS8/PEM format, or it needs a passphrase",
		);
	}
}

function supportedType(
	key: KeyObject,
): keyof typeof ECDSA | "ssh-rsa" | "ssh-ed25519" {
	if (key.asymmetricKeyType === "ed25519") return "ssh-ed25519";
	if (key.asymmetricKeyType === "rsa") return "ssh-rsa";
	if (key.asymmetricKeyType === "ec") {
		const curve = key.asymmetricKeyDetails?.namedCurve;
		const name = NAMED_CURVE[curve as keyof typeof NAMED_CURVE];
		if (name) return name;
	}
	throw invalid(
		"This key type is not supported: use ed25519, rsa or ecdsa (P-256, P-384, P-521)",
	);
}

/** Type, OpenSSH public key line and `SHA256:` fingerprint of a private key. */
export function describeKey(
	key: KeyObject,
	comment: string,
): { type: SshKeyType; publicKey: string; fingerprint: string } {
	const name = supportedType(key);
	const jwk = createPublicKey(key).export({ format: "jwk" });
	const field = (value: string | undefined) =>
		Buffer.from(value ?? "", "base64url");
	let rest: Buffer;
	let type: SshKeyType;
	if (name === "ssh-ed25519") {
		type = "ed25519";
		rest = sshString(field(jwk.x));
	} else if (name === "ssh-rsa") {
		type = "rsa";
		rest = Buffer.concat([mpint(field(jwk.e)), mpint(field(jwk.n))]);
	} else {
		type = "ecdsa";
		const { id, size } = ECDSA[name];
		const pad = (bytes: Buffer) =>
			Buffer.concat([Buffer.alloc(size - bytes.length), bytes]);
		rest = Buffer.concat([
			sshString(id),
			sshString(
				Buffer.concat([Buffer.from([4]), pad(field(jwk.x)), pad(field(jwk.y))]),
			),
		]);
	}
	const blob = Buffer.concat([sshString(name), rest]);
	return {
		type,
		publicKey: `${name} ${blob.toString("base64")} ${comment}`,
		fingerprint: fingerprintOf(blob),
	};
}

/**
 * What the vault seals: OpenSSH format for ed25519 (what `neo keygen` writes, and what every ssh reads),
 * unencrypted PKCS8 PEM for rsa and ecdsa (libcrypto based ssh reads it).
 */
export function storablePrivate(key: KeyObject, comment: string): string {
	if (supportedType(key) === "ssh-ed25519") {
		const { d, x } = key.export({ format: "jwk" });
		return encodeEd25519(
			Buffer.from(d ?? "", "base64url"),
			Buffer.from(x ?? "", "base64url"),
			comment,
		).privateKey;
	}
	return key.export({ format: "pem", type: "pkcs8" }) as string;
}

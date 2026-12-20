import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";

const KEY_TYPE = "ssh-ed25519";
const COMMENT = /^[A-Za-z0-9@._-]{1,64}$/;

export function uint32(value: number): Buffer {
	const buffer = Buffer.alloc(4);
	buffer.writeUInt32BE(value);
	return buffer;
}

/** SSH wire `string`: uint32 length followed by the bytes. */
export function sshString(data: Buffer | string): Buffer {
	const body = typeof data === "string" ? Buffer.from(data, "utf8") : data;
	return Buffer.concat([uint32(body.length), body]);
}

/** `SHA256:` fingerprint of a public key blob, as OpenSSH prints it. */
export function fingerprintOf(publicBlob: Buffer): string {
	return `SHA256:${createHash("sha256").update(publicBlob).digest("base64").replace(/=+$/, "")}`;
}

/**
 * The OpenSSH encoding of an ed25519 key. Format per OpenSSH PROTOCOL.key: unencrypted
 * ("none" cipher and KDF), one key, private section padded to the 8-byte block.
 */
export function encodeEd25519(
	seed: Buffer,
	publicRaw: Buffer,
	comment: string,
): {
	privateKey: string;
	publicKey: string;
	fingerprint: string;
} {
	const publicBlob = Buffer.concat([sshString(KEY_TYPE), sshString(publicRaw)]);

	const check = randomBytes(4);
	const unpadded = Buffer.concat([
		check,
		check,
		sshString(KEY_TYPE),
		sshString(publicRaw),
		sshString(Buffer.concat([seed, publicRaw])),
		sshString(comment),
	]);
	const padLength = (8 - (unpadded.length % 8)) % 8;
	const padding = Buffer.from(
		Array.from({ length: padLength }, (_, index) => index + 1),
	);
	const privateSection = Buffer.concat([unpadded, padding]);

	const body = Buffer.concat([
		Buffer.from("openssh-key-v1\0", "latin1"),
		sshString("none"),
		sshString("none"),
		sshString(""),
		uint32(1),
		sshString(publicBlob),
		sshString(privateSection),
	]);
	const wrapped = body.toString("base64").replace(/(.{70})(?=.)/g, "$1\n");

	return {
		privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`,
		publicKey: `${KEY_TYPE} ${publicBlob.toString("base64")} ${comment}`,
		fingerprint: fingerprintOf(publicBlob),
	};
}

/** Generate an ed25519 key. */
export function generateEd25519(comment: string): {
	privateKey: string;
	publicKey: string;
	fingerprint: string;
} {
	if (!COMMENT.test(comment)) {
		throw new Error("key comment must match [A-Za-z0-9@._-]{1,64}");
	}

	const pair = generateKeyPairSync("ed25519");
	// The raw keys are the last 32 bytes of the DER encodings (fixed-length ed25519 headers in front).
	const publicRaw = pair.publicKey
		.export({ format: "der", type: "spki" })
		.subarray(-32);
	const seed = pair.privateKey
		.export({ format: "der", type: "pkcs8" })
		.subarray(-32);
	return encodeEd25519(seed, publicRaw, comment);
}

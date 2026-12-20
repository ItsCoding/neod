import {
	createCipheriv,
	createDecipheriv,
	hkdfSync,
	randomBytes,
} from "node:crypto";

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const AAD = Buffer.from("neo/data-key", "utf8");
const INFO = "neo/recovery-wrap/v1";

// The recovery code is random, not a password: a slow key derivation would add nothing. HKDF with a per-wrap salt
// turns it into the key that wraps the data key.
function wrappingKey(recovery: Buffer, salt: Buffer): Buffer {
	return Buffer.from(hkdfSync("sha256", recovery, salt, INFO, KEY_BYTES));
}

/** Wraps a 32-byte data key under a fresh random recovery code. The code is shown to the owner once and stored nowhere. */
export function wrapKeyForRecovery(key: Buffer): {
	recoveryCode: string;
	blob: string;
} {
	if (key.length !== KEY_BYTES) {
		throw new Error("the key to wrap must be 32 bytes");
	}

	const recovery = randomBytes(KEY_BYTES);
	const salt = randomBytes(SALT_BYTES);
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv(
		"aes-256-gcm",
		wrappingKey(recovery, salt),
		nonce,
	);
	cipher.setAAD(AAD);
	const sealed = Buffer.concat([
		cipher.update(key),
		cipher.final(),
		cipher.getAuthTag(),
	]);

	return {
		recoveryCode: recovery.toString("hex").replace(/(.{8})(?=.)/g, "$1-"),
		blob: Buffer.concat([salt, nonce, sealed]).toString("base64url"),
	};
}

/** The data key out of its wrap. A wrong recovery code and a damaged blob fail the same way. */
export function unwrapWithRecovery(blob: string, recoveryCode: string): Buffer {
	const digits = recoveryCode.replace(/[\s-]/g, "").toLowerCase();
	const wrapped = Buffer.from(blob, "base64url");
	try {
		if (
			!/^[0-9a-f]{64}$/.test(digits) ||
			wrapped.length !== SALT_BYTES + NONCE_BYTES + KEY_BYTES + TAG_BYTES
		) {
			throw new Error("malformed");
		}

		const salt = wrapped.subarray(0, SALT_BYTES);
		const nonce = wrapped.subarray(SALT_BYTES, SALT_BYTES + NONCE_BYTES);
		const sealed = wrapped.subarray(SALT_BYTES + NONCE_BYTES);
		const decipher = createDecipheriv(
			"aes-256-gcm",
			wrappingKey(Buffer.from(digits, "hex"), salt),
			nonce,
			{
				authTagLength: TAG_BYTES,
			},
		);
		decipher.setAAD(AAD);
		decipher.setAuthTag(sealed.subarray(KEY_BYTES));
		return Buffer.concat([
			decipher.update(sealed.subarray(0, KEY_BYTES)),
			decipher.final(),
		]);
	} catch {
		throw new Error("the recovery code does not open this key");
	}
}

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// What a note says, sealed for one row with its project's note key: the row's id is part of what is checked, so a sealed
// text cannot be moved to another row.

const NONCE = 12;
const TAG = 16;

export function seal(key: Buffer, id: string, content: object): Buffer {
	const nonce = randomBytes(NONCE);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(id));
	return Buffer.concat([
		nonce,
		cipher.update(JSON.stringify(content), "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}

/** Throws when the key is not the one, or a byte was changed. */
export function unseal(key: Buffer, id: string, sealed: Buffer): unknown {
	const decipher = createDecipheriv(
		"aes-256-gcm",
		key,
		sealed.subarray(0, NONCE),
	);
	decipher.setAAD(Buffer.from(id));
	decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
	return JSON.parse(
		Buffer.concat([
			decipher.update(sealed.subarray(NONCE, sealed.length - TAG)),
			decipher.final(),
		]).toString("utf8"),
	);
}

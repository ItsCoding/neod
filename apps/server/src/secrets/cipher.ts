import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Seals a value with AES-256-GCM. The secret's name is bound as AAD, so a blob moved to another name does not open. */
export function encrypt(key: Buffer, plaintext: string, aad: string): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv, {
		authTagLength: TAG_BYTES,
	});
	cipher.setAAD(Buffer.from(aad, "utf8"));
	const ciphertext = Buffer.concat([
		cipher.update(plaintext, "utf8"),
		cipher.final(),
	]);
	const tag = cipher.getAuthTag();
	return [
		VERSION,
		iv.toString("base64url"),
		tag.toString("base64url"),
		ciphertext.toString("base64url"),
	].join(".");
}

export function decrypt(key: Buffer, blob: string, aad: string): string {
	const [version, ivPart, tagPart, ctPart] = blob.split(".");
	if (version !== VERSION || !ivPart || !tagPart || !ctPart) {
		throw new Error("unsupported secret blob format");
	}

	try {
		const decipher = createDecipheriv(
			"aes-256-gcm",
			key,
			Buffer.from(ivPart, "base64url"),
			{ authTagLength: TAG_BYTES },
		);
		decipher.setAAD(Buffer.from(aad, "utf8"));
		// Node would accept a shorter tag (down to 4 bytes) and check only that prefix, which makes forgery cheap.
		const tag = Buffer.from(tagPart, "base64url");
		if (tag.length !== TAG_BYTES) throw new Error("bad tag length");
		decipher.setAuthTag(tag);
		return Buffer.concat([
			decipher.update(Buffer.from(ctPart, "base64url")),
			decipher.final(),
		]).toString("utf8");
	} catch {
		// Node's own message is not passed on: it must never be assumed free of the input.
		throw new Error("secret cannot be decrypted with this key and name");
	}
}

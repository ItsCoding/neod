import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";

export class KeyFileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "KeyFileError";
	}
}

/**
 * Load the AES key from a host file kept outside the database and outside
 * database backups. A database dump alone must never be decryptable.
 */
export function loadKeyFile(path: string): Buffer {
	const stats = statSync(path);
	if ((stats.mode & 0o077) !== 0) {
		throw new KeyFileError(
			`key file ${path} must not be readable by group or other`,
		);
	}

	const hex = readFileSync(path, "utf8").trim();
	if (!/^[0-9a-f]{64}$/i.test(hex)) {
		throw new KeyFileError(
			`key file ${path} must contain exactly 64 hex characters (32 bytes)`,
		);
	}

	return Buffer.from(hex, "hex");
}

/** Write a new random key file, mode 0600. Refuses to overwrite an existing file. */
export function generateKeyFile(path: string): void {
	writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, {
		mode: 0o600,
		flag: "wx",
	});
}

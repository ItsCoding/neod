import { type Algorithm, hash, verify } from "@node-rs/argon2";

// The library defaults, written out so a change to the library cannot change stored hashes silently.
const ARGON2 = {
	// Argon2id; the library's enum is an ambient const enum, which verbatimModuleSyntax cannot import as a value.
	algorithm: 2 satisfies Algorithm,
	memoryCost: 19456,
	timeCost: 2,
	parallelism: 1,
};

export const MIN_PASSWORD_LENGTH = 12;

export function hashPassword(password: string): Promise<string> {
	return hash(password, ARGON2);
}

export async function verifyPassword(
	passwordHash: string,
	password: string,
): Promise<boolean> {
	try {
		return await verify(passwordHash, password);
	} catch {
		return false;
	}
}

let dummyHash: Promise<string> | undefined;

/** Does the same work as a real check, so an unknown owner takes as long as a wrong password. */
export async function verifyDummy(password: string): Promise<false> {
	dummyHash ??= hashPassword("neo-dummy-password");
	await verifyPassword(await dummyHash, password);
	return false;
}

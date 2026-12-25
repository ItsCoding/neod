import { type Algorithm, hash, verify } from "@node-rs/argon2";
import { COMMON_PASSWORDS } from "./common-passwords.js";

// The library defaults, written out so a change to the library cannot change stored hashes silently.
const ARGON2 = {
	// Argon2id; the library's enum is an ambient const enum, which verbatimModuleSyntax cannot import as a value.
	algorithm: 2 satisfies Algorithm,
	memoryCost: 19456,
	timeCost: 2,
	parallelism: 1,
};

export const MIN_PASSWORD_LENGTH = 12;

/** The same letters can be typed as one code point or two: a password is kept and counted in one form (NFC). */
const inOneForm = (password: string) => password.normalize("NFC");

/** Why `password` cannot be set, in words for the person setting it, or null. Asked where one is set, never at sign-in. */
export function passwordProblem(password: string): string | null {
	const normal = inOneForm(password);
	if ([...normal].length < MIN_PASSWORD_LENGTH)
		return `The password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
	if (COMMON_PASSWORDS.has(normal.toLowerCase()))
		return "That is one of the most common passwords. Choose another one; a few words you can remember work well.";
	return null;
}

export function hashPassword(password: string): Promise<string> {
	return hash(inOneForm(password), ARGON2);
}

export async function verifyPassword(
	passwordHash: string,
	password: string,
): Promise<boolean> {
	const normal = inOneForm(password);
	try {
		if (await verify(passwordHash, normal)) return true;
		// or stored in the form it is typed in here
		return normal !== password && (await verify(passwordHash, password));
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

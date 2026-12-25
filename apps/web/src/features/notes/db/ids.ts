const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** A new id for an entry, column, view or option: twelve lowercase letters and digits. */
export function newDbId(): string {
	// `getRandomValues` also works on a plain HTTP page, where `randomUUID` does not exist.
	const bytes = crypto.getRandomValues(new Uint8Array(12));
	return Array.from(bytes, (b) => ALPHABET[b % 36]).join("");
}

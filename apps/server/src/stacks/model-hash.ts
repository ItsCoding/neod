import { sha256Hex } from "./compose-file.js";

/** `value` with the keys of every object in one order. */
const sorted = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(sorted);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
	);
};

/**
 * What box 1 checked, in one hash: the model, the override and the project's `.env`. The box compares it with what arrived
 * before it runs anything. (The box does not work the model out again from the compose file: two boxes can run different
 * Compose versions, which write the same file differently.)
 *
 * The model is hashed in one canonical form, read from JSON as the box reads it and with its keys sorted at every level: the
 * order of keys says nothing, and it is not the same on both sides (Compose prints them in one, the input's schema keeps
 * them in another).
 */
export const modelHashOf = (
	frozen: unknown,
	override: string,
	frozenEnv: string,
): string =>
	sha256Hex(
		JSON.stringify([
			sorted(JSON.parse(JSON.stringify(frozen))),
			override,
			frozenEnv,
		]),
	);

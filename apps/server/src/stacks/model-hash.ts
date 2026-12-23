import { sha256Hex } from "./compose-file.js";

/**
 * What box 1 checked, in one hash: the model, the override and the project's `.env`. The box compares it with what arrived
 * before it runs anything. (The box does not work the model out again from the compose file: two boxes can run different
 * Compose versions, which write the same file differently.)
 */
export const modelHashOf = (
	frozen: unknown,
	override: string,
	frozenEnv: string,
): string => sha256Hex(JSON.stringify([frozen, override, frozenEnv]));

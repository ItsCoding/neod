// What a risk key is made with. A value may hold a password, so no key spells it out or carries a plain hash of it.
import { createHmac, randomBytes } from "node:crypto";
import { NeoError } from "@neo/shared";
import { ValueRedactor } from "../jobs/redact.js";
import type { SecretStore } from "../secrets/store.js";

/** The purpose of the key made from the data key for risk keys. */
const PURPOSE = "neo-stack-risk:v1";

export interface Seal {
	/** A keyed hash of `data`, 16 hex digits. */
	mac(data: string | Buffer): string;
	/** `text` without the stack's secret values. */
	hide(text: string): string;
}

const sealOf = (
	mac: (data: string | Buffer) => string,
	secrets: readonly string[],
): Seal => {
	const known = new ValueRedactor();
	known.learn(secrets);
	return {
		mac: (data) => mac(data).slice(0, 16),
		hide: (text) => known.apply(text),
	};
};

/**
 * The seal of the server that decides (also for a stack on another box): its key is made from the data key, which never
 * leaves it. Without that key a hash cannot be made and the call that needs one fails (`UNAVAILABLE`). On another data key
 * (a new server, a lost key) no earlier hash matches, so neod asks again.
 */
export const serverSeal = (
	store: Pick<SecretStore, "mac">,
	secrets: readonly string[],
): Seal =>
	sealOf((data) => {
		try {
			return store.mac(PURPOSE, data);
		} catch (error) {
			if (!(error instanceof NeoError) || error.code !== "UNAVAILABLE")
				throw error;
			throw new NeoError(
				"UNAVAILABLE",
				"neod's secret key is not loaded, so a setting whose value is kept secret cannot be approved or deployed. Restore the key, or take the setting out of the compose file.",
			);
		}
	}, secrets);

const PROCESS_KEY = randomBytes(32);

/**
 * For whoever only reads the codes of the flags, and for tests: keys that hold within this process alone. A deploy or a
 * check that keeps or shows keys takes `serverSeal`.
 */
export const unkeptSeal: Seal = sealOf(
	(data) => createHmac("sha256", PROCESS_KEY).update(data).digest("hex"),
	[],
);

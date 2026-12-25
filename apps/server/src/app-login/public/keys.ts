import type { Db } from "../../db/open.js";
import { oidcKey } from "../../db/schema.js";
import type { SecretStore } from "../../secrets/store.js";
import { createSigningKeys } from "../keys.js";

// The keys that sign what an app is told through the sign-in from outside: a list of their own, never that of the pass.
// The public part of the sign-in is given the private halves over neod's socket, because the provider signs there.

export const PROVIDER_KEY_PREFIX = "app-login/provider-key/";
/** A new key is listed this long before it signs: apps keep the list they fetched. */
export const PROVIDER_KEY_OVERLAP_MS = 60 * 60_000;
/** The old key stays listed this long after the new one took over. */
export const PROVIDER_KEY_TAIL_MS = 60 * 60_000;

export const createProviderKeys = (
	db: Db,
	secrets: SecretStore,
	clock: () => number,
) =>
	createSigningKeys(db, secrets, clock, {
		table: oidcKey,
		prefix: PROVIDER_KEY_PREFIX,
		alg: "RS256",
		overlapMs: PROVIDER_KEY_OVERLAP_MS,
		tailMs: PROVIDER_KEY_TAIL_MS,
	});
export type ProviderKeys = ReturnType<typeof createProviderKeys>;

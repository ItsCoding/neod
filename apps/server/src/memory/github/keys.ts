import { MemoryGithubOwner, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import type { SecretStore } from "../../secrets/store.js";

// The owner's GitHub keys for the timeline, and what neod remembers about asking. A key is written only: it is in no
// answer, no log and no error.

const PREFIX = "memory/github/";
const SETTING = "memory.github";
const TOKEN = /^(github_pat_|gh[a-z]_)[A-Za-z0-9_]{20,250}$/;

const State = z.object({
	on: z.boolean().default(false),
	/** By the token's mac: when GitHub refused it, until when it takes no more, and whose it is. */
	refused: z.record(z.string(), z.number()).default({}),
	limited: z.record(z.string(), z.number()).default({}),
	logins: z.record(z.string(), z.string()).default({}),
});
export type GithubState = z.infer<typeof State>;

export type GithubSecrets = Pick<
	SecretStore,
	"get" | "put" | "delete" | "list" | "mac" | "updatedAt"
>;

export function createGithubKeys(
	db: Db,
	secrets: GithubSecrets,
	clock: () => number,
) {
	const state = (): GithubState => {
		const row = db.select().from(setting).where(eq(setting.key, SETTING)).get();
		const kept = State.safeParse(row?.value ?? {});
		return kept.success ? kept.data : State.parse({});
	};
	const change = (how: (next: GithubState) => void) => {
		const next = state();
		how(next);
		const kept = { value: next, updatedAt: clock() };
		db.insert(setting)
			.values({ key: SETTING, ...kept })
			.onConflictDoUpdate({ target: setting.key, set: kept })
			.run();
	};
	/** A name for a token that tells nothing about it: a new token is a new name. */
	const mac = (token: string) => secrets.mac("memory-github", token);
	const name = (owner: string) => {
		const found = MemoryGithubOwner.safeParse(owner);
		if (!found.success)
			throw new NeoError("INVALID", "That is not a GitHub account name.");
		return `${PREFIX}${found.data.toLowerCase()}`;
	};
	const get = (owner: string): string | null =>
		secrets.get(name(owner))?.reveal() ?? null;

	return {
		state,
		change,
		mac,
		get,
		set(owner: string, key: string) {
			const at = name(owner);
			if (!TOKEN.test(key))
				throw new NeoError(
					"INVALID",
					"That does not look like a GitHub token.",
				);
			secrets.put(at, key);
			change((next) => {
				// set again, it is tried again
				delete next.refused[mac(key)];
				delete next.limited[mac(key)];
				delete next.logins[mac(key)];
			});
		},
		remove(owner: string) {
			secrets.delete(name(owner));
		},
		list() {
			const { refused } = state();
			return secrets
				.list(PREFIX)
				.map((found) => found.name.slice(PREFIX.length))
				.sort()
				.flatMap((owner) => {
					const token = get(owner);
					if (!token) return [];
					const since = refused[mac(token)];
					return [
						{
							owner,
							endsIn: token.slice(-4),
							addedAt: secrets.updatedAt(`${PREFIX}${owner}`) ?? 0,
							...(since !== undefined && { refusedSince: since }),
						},
					];
				});
		},
	};
}
export type GithubKeys = ReturnType<typeof createGithubKeys>;

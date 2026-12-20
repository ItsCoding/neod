import { NeoError } from "@neo/shared";
import type { SecretStore } from "../secrets/store.js";
import { ANTHROPIC_KEY_SECRET, anthropicBaseURL } from "./runner.js";

// The Anthropic API key (spec 7): sealed in the `SecretStore` under `assistant/anthropic-key`, read by the runner for each run, and
// never given to the browser. What leaves this file is `status()`: whether a key is set and its last four characters. Setting and
// removing it are owner-only (`apikey-router.ts`: `recentLoginProcedure`, audited); no Assistant tool has this store.

/** The shape of an Anthropic key: the `sk-ant-` prefix and the URL-safe characters after it. */
const KEY_FORMAT = /^sk-ant-[A-Za-z0-9_-]{16,300}$/;

export interface ApiKeyStatus {
	/** A key is stored. */
	set: boolean;
	/** The last four characters of the key, or null. Never more. */
	endsIn: string | null;
	/** The secret store has its data key, so a key can be stored at all. */
	available: boolean;
}

export interface ConnectionResult {
	ok: boolean;
	/** A fixed sentence for the owner, never text that came from the other side. */
	message: string;
}

/** Calls the model API with a key and says whether it was accepted. Injected: tests give the fake Anthropic, never the real one. */
export type KeyCheck = (key: string) => Promise<ConnectionResult>;

export interface ApiKeys {
	status(): ApiKeyStatus;
	/** Validates the format, then seals the key. The value is not returned. */
	set(key: string): void;
	remove(): void;
	/** Asks the API whether the stored key works. A fixed sentence either way. */
	test(): Promise<ConnectionResult>;
}

/**
 * The check against the model API: `count_tokens` for the cheapest model (it needs a valid key and costs nothing). `baseURL` and
 * `fetch` are the runner's own, so a test that points the runner at the fake Anthropic points this at it too.
 */
export function checkKeyOverHttp(options: {
	baseURL?: string;
	fetch?: typeof fetch;
}): KeyCheck {
	// The same address the run uses (`anthropicBaseURL`), so "Test key" checks the server the key will be sent to.
	const base = anthropicBaseURL(options.baseURL);
	const send = options.fetch ?? fetch;
	return async (key) => {
		try {
			const response = await send(`${base}/messages/count_tokens`, {
				method: "POST",
				headers: {
					"x-api-key": key,
					"anthropic-version": "2023-06-01",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					model: "claude-haiku-5-5",
					messages: [{ role: "user", content: "ping" }],
				}),
				signal: AbortSignal.timeout(10_000),
			});
			await response.body?.cancel().catch(() => {});
			if (response.ok) return { ok: true, message: "The key works." };
			if (response.status === 401 || response.status === 403)
				return { ok: false, message: "Anthropic did not accept this key." };
			return {
				ok: false,
				message: `Anthropic answered with an error (${response.status}). Try again later.`,
			};
		} catch {
			return { ok: false, message: "Anthropic could not be reached." };
		}
	};
}

export function createApiKeys(deps: {
	secrets: Pick<SecretStore, "available" | "get" | "put" | "delete">;
	check: KeyCheck;
}): ApiKeys {
	const { secrets } = deps;
	const stored = (): string | undefined =>
		secrets.available
			? secrets.get(ANTHROPIC_KEY_SECRET)?.reveal() || undefined
			: undefined;

	return {
		status() {
			const key = stored();
			return {
				set: key !== undefined,
				endsIn: key === undefined ? null : key.slice(-4),
				available: secrets.available,
			};
		},

		set(input) {
			if (!secrets.available)
				throw new NeoError(
					"UNAVAILABLE",
					"Secrets cannot be stored on this server.",
				);
			const key = input.trim();
			// A fixed sentence: the value never goes into an error.
			if (!KEY_FORMAT.test(key))
				throw new NeoError(
					"INVALID",
					"That does not look like an Anthropic API key. It starts with sk-ant-.",
				);
			secrets.put(ANTHROPIC_KEY_SECRET, key);
		},

		remove() {
			if (secrets.available) secrets.delete(ANTHROPIC_KEY_SECRET);
		},

		async test() {
			const key = stored();
			if (key === undefined)
				return { ok: false, message: "No Anthropic API key is set." };
			return deps.check(key);
		},
	};
}

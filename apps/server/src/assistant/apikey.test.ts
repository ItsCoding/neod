import { randomBytes } from "node:crypto";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import {
	type ConnectionResult,
	checkKeyOverHttp,
	createApiKeys,
} from "./apikey.js";
import { ANTHROPIC_KEY_SECRET } from "./runner.js";

const KEY = "sk-ant-api03-ABCDEFGHIJKLMNOP0123456789-_wxyz";

function setup(withKey = true) {
	const db = openDb(":memory:");
	runMigrations(db);
	const secrets = new SecretStore(db, withKey ? randomBytes(32) : undefined);
	const seen: string[] = [];
	const keys = createApiKeys({
		secrets,
		check: async (key) => {
			seen.push(key);
			return { ok: true, message: "The key works." };
		},
	});
	return { db, secrets, keys, seen };
}

describe("the stored key", () => {
	test("nothing stored: not set, no digits", () => {
		const { keys } = setup();
		expect(keys.status()).toEqual({
			set: false,
			endsIn: null,
			available: true,
		});
	});

	test("set stores it under assistant/anthropic-key, and status shows the last four characters only", () => {
		const { keys, secrets } = setup();
		keys.set(`  ${KEY}\n`);
		expect(secrets.get(ANTHROPIC_KEY_SECRET)?.reveal()).toBe(KEY);
		const status = keys.status();
		expect(status).toEqual({ set: true, endsIn: "wxyz", available: true });
		expect(JSON.stringify(status)).not.toContain(KEY.slice(0, -4));
		expect(JSON.stringify(status)).not.toContain("sk-ant");
	});

	test("the value is sealed in the database, not kept as text", () => {
		const { keys, db } = setup();
		keys.set(KEY);
		const raw = db.$client.prepare("select * from sealed_secret").all();
		expect(JSON.stringify(raw)).not.toContain(KEY.slice(8, 30));
	});

	const wrong = [
		"",
		"   ",
		"hunter2",
		"sk-test-key",
		"sk-ant-short",
		"sk-ant-api03-has a space in it 0123456789",
		`sk-ant-${"a".repeat(400)}`,
		`${KEY}\nsecond line`,
		`Bearer ${KEY}`,
	];
	for (const value of wrong) {
		test(`a value of the wrong format is refused without echoing it: ${JSON.stringify(value.slice(0, 24))}`, () => {
			const { keys, secrets } = setup();
			let error: unknown;
			try {
				keys.set(value);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(NeoError);
			expect((error as NeoError).code).toBe("INVALID");
			if (value.trim() !== "")
				expect((error as NeoError).message).not.toContain(value.trim());
			expect(secrets.has(ANTHROPIC_KEY_SECRET)).toBe(false);
		});
	}

	test("a second set replaces the key, remove deletes it", () => {
		const { keys, secrets } = setup();
		keys.set(KEY);
		keys.set("sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZ-1234");
		expect(keys.status().endsIn).toBe("1234");
		keys.remove();
		expect(keys.status()).toEqual({
			set: false,
			endsIn: null,
			available: true,
		});
		expect(secrets.has(ANTHROPIC_KEY_SECRET)).toBe(false);
		keys.remove(); // again: nothing happens
	});

	test("a server without a data key cannot store one and says so", () => {
		const { keys } = setup(false);
		expect(keys.status()).toEqual({
			set: false,
			endsIn: null,
			available: false,
		});
		expect(() => keys.set(KEY)).toThrow(/cannot be stored/);
		expect(() => keys.remove()).not.toThrow();
	});

	test("test sends the stored key to the check and nothing else; no key, no call", async () => {
		const { keys, seen } = setup();
		expect(await keys.test()).toEqual({
			ok: false,
			message: "No Anthropic API key is set.",
		});
		expect(seen).toEqual([]);
		keys.set(KEY);
		expect(await keys.test()).toEqual({ ok: true, message: "The key works." });
		expect(seen).toEqual([KEY]);
	});
});

describe("the connection check over HTTP", () => {
	function stub(answer: () => Response | Promise<Response>) {
		const calls: { url: string; init: RequestInit }[] = [];
		const send = (async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), init: init ?? {} });
			return answer();
		}) as typeof fetch;
		return { calls, send };
	}
	const run = (answer: () => Response | Promise<Response>) => {
		const { calls, send } = stub(answer);
		return {
			calls,
			result: checkKeyOverHttp({
				baseURL: "http://fake.test/v1/",
				fetch: send,
			})(KEY),
		};
	};

	test("the key goes in the header of a count_tokens call to the given address, never in the URL or the body", async () => {
		const { calls, result } = run(() => new Response("{}", { status: 200 }));
		expect(await result).toEqual<ConnectionResult>({
			ok: true,
			message: "The key works.",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("http://fake.test/v1/messages/count_tokens");
		expect(calls[0]?.url).not.toContain(KEY);
		expect(String(calls[0]?.init.body)).not.toContain(KEY);
		const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
		expect(headers["x-api-key"]).toBe(KEY);
	});

	test("a refusal, an error and an unreachable server each give a fixed sentence that does not repeat what came back", async () => {
		const refused = await run(
			() => new Response(`{"error":"invalid key ${KEY}"}`, { status: 401 }),
		).result;
		expect(refused).toEqual({
			ok: false,
			message: "Anthropic did not accept this key.",
		});
		const broken = await run(() => new Response("oops", { status: 529 }))
			.result;
		expect(broken.ok).toBe(false);
		expect(broken.message).toContain("529");
		const down = await run(() => {
			throw new Error(`connect ECONNREFUSED while sending ${KEY}`);
		}).result;
		expect(down).toEqual({
			ok: false,
			message: "Anthropic could not be reached.",
		});
		for (const result of [refused, broken, down])
			expect(JSON.stringify(result)).not.toContain(KEY);
	});
});

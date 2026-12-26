import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeAnthropic,
	startFakeAnthropic,
} from "../../../../../tests/support/fake-anthropic/server.js";
import { BatchError, type BatchResult, createBatches } from "./batches.js";
import type { PageRequest } from "./prompt.js";

// Against the fake only. Made-up sentences.

let fake: FakeAnthropic;
let key: string | undefined;
let urls: string[];
beforeEach(async () => {
	fake = await startFakeAnthropic(0, { expectKey: "test-key" });
	key = "test-key";
	urls = [];
});
afterEach(async () => {
	await fake.close();
});

const counting: typeof fetch = (input, init) => {
	urls.push(String(input));
	return fetch(input, init);
};
const real = (over: { fetch?: typeof fetch } = {}) =>
	createBatches({
		apiKey: () => key,
		baseURL: `${fake.url}/v1`,
		fetch: counting,
		...over,
	});
/** As a caller whose projects stay answered. */
const batches = (over: { fetch?: typeof fetch } = {}) => {
	const api = real(over);
	return {
		...api,
		submit: (asked: Parameters<typeof api.submit>[0]) =>
			api.submit(asked, () => true),
	};
};

const params = (text: string): PageRequest => ({
	model: "claude-sonnet-5-5",
	max_tokens: 8000,
	system: "Rules.",
	messages: [{ role: "user", content: text }],
	output_config: {
		effort: "low",
		format: { type: "json_schema", schema: { type: "object" } },
	},
});
const requests = [
	{ id: "request-one", params: params("zzfirst") },
	{ id: "request-two", params: params("zzsecond") },
];
const all = async (results: AsyncIterable<BatchResult>) => {
	const found: BatchResult[] = [];
	for await (const result of results) found.push(result);
	return found;
};
const failure = async (run: () => Promise<unknown>): Promise<BatchError> => {
	try {
		await run();
	} catch (error) {
		return error as BatchError;
	}
	throw new Error("it did not fail");
};

describe("a batch", () => {
	test("is submitted as it is, and its results are matched by id, not by order", async () => {
		fake.script([{ content: [{ type: "text", text: "answer one" }] }], {
			match: "zzfirst",
		});
		fake.script([{ content: [{ type: "text", text: "answer two" }] }], {
			match: "zzsecond",
		});
		const api = batches();
		const id = await api.submit(requests);
		expect(fake.batches.list()[0]?.requests).toEqual(
			requests.map((r) => ({ custom_id: r.id, params: r.params })),
		);
		expect(await api.status(id)).toBe("ended");
		const found = await all(api.results(id));
		// the fake answers in reverse
		expect(found.map((r) => r.id)).toEqual(["request-two", "request-one"]);
		const answers = new Map(
			found.map((r) => [
				r.id,
				"message" in r ? r.message.content[0]?.text : r.failed,
			]),
		);
		expect(answers.get("request-one")).toBe("answer one");
		expect(answers.get("request-two")).toBe("answer two");
		const [first] = found;
		expect(first && "message" in first && first.message).toMatchObject({
			model: "claude-sonnet-5-5",
			stop_reason: "end_turn",
			usage: { output_tokens: 5 },
		});
	});

	test("waits, and is then errored or expired", async () => {
		const api = batches();
		fake.batches.behave("stays");
		const id = await api.submit(requests);
		expect(await api.status(id)).toBe("in_progress");
		fake.batches.error(1);
		fake.batches.behave("ends");
		expect(await api.status(id)).toBe("ended");
		expect(
			(await all(api.results(id))).map((r) => ("failed" in r ? r.failed : "")),
		).toEqual(["", "errored"]);

		fake.batches.behave("expires");
		const late = await api.submit(requests);
		expect(await api.status(late)).toBe("ended");
		expect(await all(api.results(late))).toEqual([
			{ id: "request-two", failed: "expired" },
			{ id: "request-one", failed: "expired" },
		]);
	});

	test("that runs is cancelled, then deleted; doing either again is no error", async () => {
		const api = batches();
		fake.batches.behave("stays");
		const id = await api.submit(requests);
		await api.cancel(id);
		expect(fake.batches.list()[0]?.status).toBe("canceling");
		expect(await api.status(id)).toBe("ended");
		await api.cancel(id);
		await api.remove(id);
		expect(fake.batches.list()[0]?.deleted).toBe(true);
		await api.remove(id);
		await api.cancel(id);
		expect(await api.status(id)).toBe("gone");
	});

	test("that still runs is not deleted", async () => {
		const api = batches();
		fake.batches.behave("stays");
		const id = await api.submit(requests);
		expect((await failure(() => api.remove(id))).code).toBe("api");
		expect(fake.batches.list()[0]?.deleted).toBe(false);
	});

	test("a 404 is `gone`, and so are results after 29 days", async () => {
		const api = batches();
		expect(await api.status("msgbatch_unknown")).toBe("gone");
		const id = await api.submit(requests);
		fake.batches.archive(id);
		expect(await api.status(id)).toBe("gone");
		const error = await failure(() => all(api.results(id)));
		expect(error.code).toBe("gone");
	});

	test("the ones made since a time are listed, newest first, over pages", async () => {
		const api = batches();
		fake.batches.behave("stays");
		const ids: string[] = [];
		for (let i = 0; i < 103; i++)
			ids.push(await api.submit([requests[0] as (typeof requests)[number]]));
		fake.batches.behave("ends");
		await api.status(ids[102] as string);
		const found = await api.since(Date.now() - 1000);
		expect(found.map((b) => b.batch)).toEqual([...ids].reverse());
		expect(found[0]?.ended).toBe(true);
		expect(found[1]?.ended).toBe(false);
		expect(await api.since(Date.now() + 3600_000)).toEqual([]);
	});

	test("every call goes to the address it was made for, never to one an answer names", async () => {
		const api = batches();
		const id = await api.submit(requests);
		await api.status(id);
		await all(api.results(id));
		await api.remove(id);
		for (const url of urls)
			expect(url.startsWith(`${fake.url}/v1/messages/batches`)).toBe(true);
		expect(urls).toHaveLength(4);
	});
});

describe("when something is wrong", () => {
	test("what no longer holds is not sent", async () => {
		const error = await failure(() => real().submit(requests, () => false));
		expect([error.code, error.mayHaveRun]).toEqual(["held", false]);
		expect(urls).toEqual([]);
	});

	test("without a key nothing is sent", async () => {
		key = undefined;
		const error = await failure(() => batches().submit(requests));
		expect(error).toBeInstanceOf(BatchError);
		expect(error.code).toBe("no-key");
		expect(error.mayHaveRun).toBe(false);
		expect(urls).toEqual([]);
	});

	test("a request that cannot have arrived made no batch; in doubt one may have", async () => {
		const made = async (code: string, message: string = code) => {
			const lost: typeof fetch = async () => {
				throw new TypeError("fetch failed", {
					cause: Object.assign(new Error(message), { code }),
				});
			};
			const error = await failure(() =>
				batches({ fetch: lost }).submit(requests),
			);
			return error.mayHaveRun;
		};
		for (const code of [
			"ENOTFOUND",
			"ECONNREFUSED",
			"CERT_HAS_EXPIRED",
			"DEPTH_ZERO_SELF_SIGNED_CERT",
		])
			await expect(made(code)).resolves.toBe(false);
		await expect(made("ECONNRESET", "socket hang up")).resolves.toBe(true);
		await expect(made("ETIMEDOUT")).resolves.toBe(true);
	});

	test("a key that is not taken is `no-key`", async () => {
		key = "another-key";
		expect((await failure(() => batches().submit(requests))).code).toBe(
			"no-key",
		);
	});

	test("no error holds request text or the key", async () => {
		const api = batches();
		const cut: typeof fetch = async (_input, init) => {
			throw new Error(`lost ${String(init?.body)} test-key`);
		};
		const errors = [];
		fake.batches.refuseNext(400, { echo: true });
		errors.push(await failure(() => api.submit(requests)));
		fake.batches.refuseNext(500, { echo: true });
		errors.push(await failure(() => api.submit(requests)));
		errors.push(await failure(() => batches({ fetch: cut }).submit(requests)));
		const garbled: typeof fetch = async () =>
			new Response("zzfirst is not an answer", { status: 200 });
		errors.push(
			await failure(() => batches({ fetch: garbled }).submit(requests)),
		);
		for (const error of errors) {
			const said = `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`;
			expect(said).not.toContain("zz");
			expect(said).not.toContain("test-key");
		}
		// whether a batch may exist all the same: it is looked for then
		expect(errors.map((e) => [e.code, e.mayHaveRun])).toEqual([
			["api", false],
			["api", true],
			["api", true],
			["api", true],
		]);
	});
});

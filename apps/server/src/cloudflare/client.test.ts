import { describe, expect, test } from "vitest";
import { CloudflareError, createCloudflareClient, pathId } from "./client.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";

const answer = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status });

function client(fetchImpl: typeof fetch, log: string[] = []) {
	const waits: number[] = [];
	return {
		waits,
		log,
		c: createCloudflareClient({
			token: () => TOKEN,
			base: "https://cf.test/client/v4",
			fetch: fetchImpl,
			sleep: async (ms) => void waits.push(ms),
			log: (l) => log.push(l),
		}),
	};
}

describe("the Cloudflare client", () => {
	test("sends the token in the Authorization header only", async () => {
		let seen: { url: string; headers: Headers } | null = null;
		const { c } = client((async (url: URL, init: RequestInit) => {
			seen = { url: String(url), headers: new Headers(init.headers) };
			return answer(200, { success: true, result: { ok: 1 } });
		}) as unknown as typeof fetch);
		await c.call("GET", "/zones", { query: { name: "example.test" } });
		expect(seen).not.toBeNull();
		expect((seen as unknown as { url: string }).url).toBe(
			"https://cf.test/client/v4/zones?name=example.test",
		);
		expect((seen as unknown as { url: string }).url).not.toContain(TOKEN);
		expect(
			(seen as unknown as { headers: Headers }).headers.get("authorization"),
		).toBe(`Bearer ${TOKEN}`);
	});

	test("retries a GET three times on 5xx and 429 with backoff, then gives the last error", async () => {
		let calls = 0;
		const { c, waits } = client((async () => {
			calls++;
			return answer(calls === 1 ? 429 : 503, {
				success: false,
				errors: [{ message: "busy" }],
			});
		}) as unknown as typeof fetch);
		const error = (await c
			.call("GET", "/x")
			.catch((e: unknown) => e)) as CloudflareError;
		expect(calls).toBe(4);
		expect(waits).toEqual([250, 1000, 2000]);
		expect(error).toBeInstanceOf(CloudflareError);
		expect(error.status).toBe(503);
	});

	test("a GET that recovers returns the result", async () => {
		let calls = 0;
		const { c } = client((async () =>
			++calls < 3
				? answer(500, { success: false, errors: [] })
				: answer(200, {
						success: true,
						result: [1],
					})) as unknown as typeof fetch);
		expect(await c.call("GET", "/x")).toEqual([1]);
	});

	test("a POST is not retried on 5xx (it could create twice) but is on 429", async () => {
		let calls = 0;
		const { c } = client((async () => {
			calls++;
			return answer(500, { success: false, errors: [{ message: "boom" }] });
		}) as unknown as typeof fetch);
		await c.call("POST", "/x", { body: {} }).catch(() => {});
		expect(calls).toBe(1);
		calls = 0;
		const r = client((async () =>
			++calls === 1
				? answer(429, { success: false, errors: [] })
				: answer(200, {
						success: true,
						result: "ok",
					})) as unknown as typeof fetch);
		expect(await r.c.call("POST", "/x", { body: {} })).toBe("ok");
	});

	test("says when a try before the last one may have done the work", async () => {
		const answers = async (method: "PUT", ...statuses: number[]) => {
			const { c } = client((async () => {
				const status = statuses.shift() ?? 500;
				if (status === 0) throw new Error("socket closed");
				return answer(status, { success: false });
			}) as unknown as typeof fetch);
			return (await c
				.call(method, "/x")
				.catch((e: unknown) => e)) as CloudflareError;
		};

		expect(await answers("PUT", 500, 403)).toMatchObject({
			status: 403,
			maybeDone: true,
		});
		expect(await answers("PUT", 0, 429, 429, 429)).toMatchObject({
			status: 429,
			maybeDone: true,
		});
		expect((await answers("PUT", 403)).maybeDone).toBe(false);
		expect((await answers("PUT", 429, 429, 429, 429)).maybeDone).toBe(false);
	});

	test("a 4xx is not retried and carries Cloudflare's sentence, never the token", async () => {
		let calls = 0;
		const { c } = client((async () => {
			calls++;
			return answer(403, {
				success: false,
				errors: [{ message: `bad token ${TOKEN}\nsecond line` }],
			});
		}) as unknown as typeof fetch);
		const error = (await c
			.call("GET", "/x")
			.catch((e: unknown) => e)) as CloudflareError;
		expect(calls).toBe(1);
		expect(error.status).toBe(403);
		expect(error.message).not.toContain(TOKEN);
		expect(error.message).not.toContain("\n");
	});

	test("a network error or a timeout becomes one fixed sentence", async () => {
		const { c } = client((async () => {
			throw new Error(`connect ECONNREFUSED ${TOKEN}`);
		}) as unknown as typeof fetch);
		const error = (await c
			.call("GET", "/x")
			.catch((e: unknown) => e)) as CloudflareError;
		expect(error.message).toBe("Could not reach Cloudflare");
		expect(error.status).toBe(0);
	});

	test("log lines carry the method, path and status only", async () => {
		const log: string[] = [];
		const { c } = client(
			(async () =>
				answer(200, {
					success: true,
					result: null,
				})) as unknown as typeof fetch,
			log,
		);
		await c.call("GET", "/zones", { query: { name: "x" } });
		expect(log).toEqual(["GET /client/v4/zones 200"]);
	});

	test("an id that goes into a path has no slash, dots or query", () => {
		expect(pathId("ab12-CD")).toBe("ab12-CD");
		for (const bad of ["../x", "a/b", "a?b", "", "-a", "a b"])
			expect(() => pathId(bad)).toThrow();
	});

	test("redirects are not followed", async () => {
		let init: RequestInit | undefined;
		const { c } = client((async (_u: URL, i: RequestInit) => {
			init = i;
			return answer(200, { success: true, result: null });
		}) as unknown as typeof fetch);
		await c.call("GET", "/x");
		expect(init?.redirect).toBe("error");
	});
});

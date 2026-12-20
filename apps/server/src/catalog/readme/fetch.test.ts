import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, test, vi } from "vitest";
import { safeLookup } from "../../iso/ssrf.js";
import {
	type Answer,
	assertAllowed,
	FetchFailed,
	type GetPolicy,
	guardedGet,
	IMAGE_TYPES,
	MAX_REDIRECTS,
	sniffImage,
	type Transport,
} from "./fetch.js";

const HOSTS = new Set(["raw.githubusercontent.com", "github.com"]);
const policy = (over: Partial<GetPolicy> = {}): GetPolicy => ({
	allowHost: (h) => HOSTS.has(h),
	maxBytes: 100,
	allowType: (t) => t === "text/plain",
	accept: "text/plain",
	...over,
});

const answer = (
	status: number,
	headers: IncomingHttpHeaders,
	...chunks: string[]
): Answer => ({
	status,
	headers,
	body: (async function* () {
		for (const c of chunks) yield Buffer.from(c);
	})(),
	destroy: vi.fn(),
});
const text = (...chunks: string[]) =>
	answer(200, { "content-type": "text/plain; charset=utf-8" }, ...chunks);

/** A server that answers by address; unknown addresses are 404. */
function serve(routes: Record<string, () => Answer>) {
	const asked: string[] = [];
	const transport: Transport = async (url) => {
		asked.push(url.href);
		return (routes[url.href] ?? (() => answer(404, {})))();
	};
	return { transport, asked };
}

const refusal = async (promise: Promise<unknown>, kind: string) => {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(FetchFailed);
	expect((error as FetchFailed).kind, (error as Error).message).toBe(kind);
};

describe("assertAllowed", () => {
	test.each([
		"http://raw.githubusercontent.com/a/b",
		"https://user:pw@raw.githubusercontent.com/a",
		"https://raw.githubusercontent.com:8443/a",
		"https://127.0.0.1/a",
		"https://[::1]/a",
		"https://169.254.169.254/latest/meta-data",
		"https://10.0.0.5/a",
		"https://2130706433/a",
		"https://example.org/a",
		"https://raw.githubusercontent.com.evil.example/a",
		"https://evilraw.githubusercontent.com/a",
		"ftp://raw.githubusercontent.com/a",
		"file:///etc/passwd",
	])("refuses %s", (address) => {
		expect(() => assertAllowed(new URL(address), (h) => HOSTS.has(h))).toThrow(
			FetchFailed,
		);
	});

	test("accepts an https address of a listed host, with or without the port 443", () => {
		for (const address of [
			"https://raw.githubusercontent.com/a/b/HEAD/README.md",
			"https://github.com:443/a",
			"https://GITHUB.com/a",
		])
			expect(() =>
				assertAllowed(new URL(address), (h) => HOSTS.has(h)),
			).not.toThrow();
	});
});

describe("guardedGet", () => {
	const start = new URL("https://raw.githubusercontent.com/a/b/HEAD/README.md");

	test("returns what a listed host answers", async () => {
		const { transport, asked } = serve({ [start.href]: () => text("hello") });
		const got = await guardedGet(start, policy(), { transport });
		expect(got.bytes.toString()).toBe("hello");
		expect(got.type).toBe("text/plain");
		expect(asked).toEqual([start.href]);
	});

	test("never asks an address that is not allowed", async () => {
		const { transport, asked } = serve({});
		await refusal(
			guardedGet(new URL("https://example.org/x"), policy(), { transport }),
			"refused",
		);
		await refusal(
			guardedGet(new URL("http://raw.githubusercontent.com/x"), policy(), {
				transport,
			}),
			"refused",
		);
		expect(asked).toEqual([]);
	});

	test("follows a redirect between listed hosts and judges every hop again", async () => {
		const { transport, asked } = serve({
			[start.href]: () =>
				answer(302, { location: "https://github.com/a/b/raw/HEAD/x" }),
			"https://github.com/a/b/raw/HEAD/x": () => text("moved"),
		});
		expect(
			(await guardedGet(start, policy(), { transport })).bytes.toString(),
		).toBe("moved");
		expect(asked).toHaveLength(2);
	});

	test.each([
		["a host that is not listed", "https://example.org/x"],
		["a plain http address", "http://github.com/x"],
		["a private address", "https://192.168.1.1/x"],
		["the metadata address", "https://169.254.169.254/latest/meta-data/"],
		["loopback", "https://[::1]:443/x"],
		["a file", "file:///etc/passwd"],
		[
			"a relative path to an unlisted host via userinfo",
			"https://github.com@example.org/x",
		],
	])("refuses a redirect to %s, without asking it", async (_name, to) => {
		const { transport, asked } = serve({
			[start.href]: () => answer(301, { location: to }),
		});
		await refusal(guardedGet(start, policy(), { transport }), "refused");
		expect(asked).toEqual([start.href]);
	});

	test("stops after a few redirects", async () => {
		const { transport, asked } = serve({
			[start.href]: () => answer(302, { location: start.href }),
		});
		await refusal(guardedGet(start, policy(), { transport }), "refused");
		expect(asked).toHaveLength(MAX_REDIRECTS + 1);
	});

	test("tells not found from a failure", async () => {
		await refusal(
			guardedGet(start, policy(), { transport: serve({}).transport }),
			"not-found",
		);
		await refusal(
			guardedGet(start, policy(), {
				transport: serve({ [start.href]: () => answer(500, {}) }).transport,
			}),
			"failed",
		);
		await refusal(
			guardedGet(start, policy(), {
				transport: async () => {
					throw new Error("getaddrinfo ENOTFOUND");
				},
			}),
			"failed",
		);
	});

	test("takes only the types it is told to", async () => {
		const html = serve({
			[start.href]: () => answer(200, { "content-type": "text/html" }, "<b>"),
		});
		await refusal(
			guardedGet(start, policy(), { transport: html.transport }),
			"bad-type",
		);
		const none = serve({ [start.href]: () => answer(200, {}, "x") });
		await refusal(
			guardedGet(start, policy(), { transport: none.transport }),
			"bad-type",
		);
		const svg = serve({
			[start.href]: () =>
				answer(200, { "content-type": "image/svg+xml" }, "<svg/>"),
		});
		await refusal(
			guardedGet(start, policy({ allowType: (t) => IMAGE_TYPES.has(t) }), {
				transport: svg.transport,
			}),
			"bad-type",
		);
	});

	test("refuses a body over the limit, by its declared length or by what arrives", async () => {
		const declared = serve({
			[start.href]: () =>
				answer(
					200,
					{ "content-type": "text/plain", "content-length": "101" },
					"x",
				),
		});
		await refusal(
			guardedGet(start, policy(), { transport: declared.transport }),
			"too-large",
		);
		const streamed = serve({
			[start.href]: () => text("x".repeat(60), "y".repeat(60)),
		});
		await refusal(
			guardedGet(start, policy(), { transport: streamed.transport }),
			"too-large",
		);
		const exact = serve({ [start.href]: () => text("x".repeat(100)) });
		expect(
			(await guardedGet(start, policy(), { transport: exact.transport })).bytes,
		).toHaveLength(100);
	});

	test("cuts a body at the limit when it is allowed to (the README)", async () => {
		const long = serve({
			[start.href]: () => text("x".repeat(60), "y".repeat(60)),
		});
		const got = await guardedGet(start, policy({ truncate: true }), {
			transport: long.transport,
		});
		expect(got.bytes).toHaveLength(100);
		expect(got.truncated).toBe(true);
	});

	test("an address is judged when the connection is made: a name that resolves to a private address is refused", async () => {
		// the transport stands for the socket: it asks the lookup it is given, as `https.request` does
		const connect: Transport = (url, o) =>
			new Promise((resolve, reject) => {
				o.lookup(url.hostname, {}, (error) =>
					error ? reject(error) : resolve(text("reached")),
				);
			});
		const resolveTo = (address: string) =>
			safeLookup(false, {
				resolve: (_host, _o, cb) => cb(null, [{ address, family: 4 }]),
				own: [],
			});
		for (const address of [
			"127.0.0.1",
			"10.1.2.3",
			"192.168.0.9",
			"172.16.0.1",
			"169.254.169.254",
			"100.64.0.7",
			"0.0.0.0",
		])
			await refusal(
				guardedGet(start, policy(), {
					transport: connect,
					lookup: resolveTo(address),
				}),
				"failed",
			);
		const ok = await guardedGet(start, policy(), {
			transport: connect,
			lookup: resolveTo("185.199.108.133"),
		});
		expect(ok.bytes.toString()).toBe("reached");
	});

	test("one of several answers that is private refuses the host", async () => {
		const connect: Transport = (url, o) =>
			new Promise((resolve, reject) => {
				o.lookup(url.hostname, { all: true }, (error) =>
					error ? reject(error) : resolve(text("reached")),
				);
			});
		const lookup = safeLookup(false, {
			resolve: (_h, _o, cb) =>
				cb(null, [
					{ address: "185.199.108.133", family: 4 },
					{ address: "::1", family: 6 },
				]),
			own: [],
		});
		await refusal(
			guardedGet(start, policy(), { transport: connect, lookup }),
			"failed",
		);
	});
});

describe("the real transport", () => {
	test("makes the connection through the address filter, without credentials and with a deadline", async () => {
		vi.resetModules();
		const seen: { options?: Record<string, unknown> } = {};
		vi.doMock("node:https", () => ({
			request: (
				_url: URL,
				options: Record<string, unknown>,
				cb: (res: unknown) => void,
			) => {
				seen.options = options;
				const handlers: Record<string, () => void> = {};
				return {
					on: (name: string, fn: () => void) => {
						handlers[name] = fn;
					},
					end: () =>
						cb({
							statusCode: 200,
							headers: { "content-type": "text/plain" },
							destroy: () => {},
							async *[Symbol.asyncIterator]() {
								yield Buffer.from("ok");
							},
						}),
				};
			},
		}));
		const { httpsTransport } = await import("./fetch.js");
		const lookup = safeLookup(false);
		const signal = AbortSignal.timeout(1000);
		const res = await httpsTransport(new URL("https://github.com/x"), {
			lookup,
			signal,
			headers: { accept: "text/plain" },
		});
		expect(res.status).toBe(200);
		expect(seen.options?.lookup).toBe(lookup);
		expect(seen.options?.signal).toBe(signal);
		expect(seen.options?.method).toBe("GET");
		vi.doUnmock("node:https");
		vi.resetModules();
	});
});

describe("sniffImage", () => {
	const png = Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		Buffer.alloc(8),
	]);
	const jpeg = Buffer.from("ffd8ffe000104a464946", "hex");
	const gif = Buffer.from("GIF89a....", "latin1");
	const webp = Buffer.concat([
		Buffer.from("RIFF"),
		Buffer.alloc(4),
		Buffer.from("WEBPVP8 "),
	]);

	test("names the kinds neod keeps by their bytes", () => {
		expect(sniffImage(png)).toEqual({ type: "image/png", ext: "png" });
		expect(sniffImage(jpeg)).toEqual({ type: "image/jpeg", ext: "jpg" });
		expect(sniffImage(gif)).toEqual({ type: "image/gif", ext: "gif" });
		expect(sniffImage(webp)).toEqual({ type: "image/webp", ext: "webp" });
	});

	test("takes nothing else: not SVG, HTML, a script or a RIFF that is not WebP", () => {
		for (const bytes of [
			Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
			Buffer.from("<?xml version='1.0'?><svg/>"),
			Buffer.from("<html><script>alert(1)</script>"),
			Buffer.from("#!/bin/sh\n"),
			Buffer.concat([
				Buffer.from("RIFF"),
				Buffer.alloc(4),
				Buffer.from("WAVEfmt "),
			]),
			Buffer.alloc(0),
			Buffer.from("GIF"),
		])
			expect(sniffImage(bytes)).toBeNull();
	});
});

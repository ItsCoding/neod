import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createConnection } from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { contentDisposition } from "../../files/routes.js";
import { SHA_HEADER } from "../internal-protocol.js";
import { NEUTRAL_PAGE } from "./pages.js";
import { type FakeLink, type PublicRig, startPublic } from "./test-support.js";

let rig: PublicRig;
beforeEach(async () => {
	rig = await startPublic();
});
afterEach(() => rig.close());

const TOKEN = "AAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "BBBBBBBBBBBBBBBBBBBBBB";

const fileLink = (over: Partial<FakeLink> = {}): FakeLink => ({
	id: "L1",
	token: TOKEN,
	kind: "download",
	title: "photo.jpg",
	item: {
		id: "I1",
		name: "photo.jpg",
		kind: "file",
		data: Buffer.from("file bytes"),
	},
	...over,
});
const otherLink = (): FakeLink => ({
	id: "L2",
	token: OTHER,
	kind: "download",
	title: "other.txt",
	item: {
		id: "I2",
		name: "other.txt",
		kind: "file",
		data: Buffer.from("other bytes"),
	},
});
const uploadLink = (): FakeLink => ({
	id: "U1",
	token: "CCCCCCCCCCCCCCCCCCCCCC",
	kind: "upload",
	title: "Trip",
	remaining: 1_000_000,
});

const cookieOf = (res: { headers: Record<string, unknown> }) => {
	const set = String(res.headers["set-cookie"]);
	return set.slice(0, set.indexOf(";"));
};

/** A response as bytes: the status, every header but the date, and the body. */
const bytesOf = (res: {
	statusCode: number;
	headers: Record<string, unknown>;
	rawPayload: Buffer;
}) =>
	JSON.stringify([
		res.statusCode,
		Object.entries(res.headers)
			.filter(([name]) => name !== "date")
			.sort(([a], [b]) => a.localeCompare(b)),
		res.rawPayload.toString("base64"),
	]);

describe("one answer for everything", () => {
	test("an unknown, an expired and a revoked token, a malformed one and a wrong host are byte for byte the same", async () => {
		rig.fake.links.push(
			fileLink({ expired: true }),
			{ ...otherLink(), revoked: true },
			uploadLink(),
		);
		const answers = new Set<string>();
		for (const url of [
			`/l/${TOKEN}`,
			`/l/${OTHER}`,
			"/l/DDDDDDDDDDDDDDDDDDDDDD",
			"/l/short",
			`/l/${"x".repeat(100)}`,
			"/l/%00%00%00%00%00%00%00%00",
			"/l/..%2f..%2fetc",
			"/nothing",
			"/",
			`/l/${TOKEN}/item/I1/content`,
		]) {
			answers.add(bytesOf(await rig.get(url)));
		}
		expect(answers.size).toBe(1);
		const wrongHost = await rig.app.inject({
			method: "GET",
			url: `/l/${TOKEN}`,
			headers: { host: "evil.test" },
		});
		expect(bytesOf(wrongHost)).toBe([...answers][0]);
		expect(wrongHost.body).toBe(NEUTRAL_PAGE);
	});

	test("a neod that is down, a download of a link that was revoked and neod's own 404 are the same page too", async () => {
		rig.fake.links.push(fileLink());
		const cookie = cookieOf(await rig.get(`/l/${TOKEN}`));
		const reference = bytesOf(await rig.get("/l/DDDDDDDDDDDDDDDDDDDDDD"));
		(rig.fake.links[0] as FakeLink).revoked = true;
		expect(
			bytesOf(
				await rig.get(`/l/${TOKEN}/item/I1/content`, { headers: { cookie } }),
			),
		).toBe(reference);
		expect(
			bytesOf(
				await rig.get(`/l/${TOKEN}/item/NOPE/content`, { headers: { cookie } }),
			),
		).toBe(reference);
		rig.fake.down = true;
		expect(bytesOf(await rig.get(`/l/${TOKEN}`))).toBe(reference);
	});
});

describe("looking tokens up", () => {
	test("20 lookups that find nothing from one address are the limit: then 429 with the same page, for good tokens too", async () => {
		rig.fake.links.push(fileLink());
		for (let i = 0; i < 20; i++) {
			const res = await rig.get(`/l/${String(i).padStart(22, "Z")}`);
			expect(res.statusCode).toBe(404);
		}
		const blocked = await rig.get(`/l/${String(99).padStart(22, "Z")}`);
		expect(blocked.statusCode).toBe(429);
		expect(blocked.body).toBe(NEUTRAL_PAGE);
		// even the right token is not looked up now
		const good = await rig.get(`/l/${TOKEN}`);
		expect(good.statusCode).toBe(429);
		expect(good.body).toBe(NEUTRAL_PAGE);
		const asked = rig.fake.calls.filter((c) => c.url === "/resolve");
		expect(asked.length).toBeLessThanOrEqual(20);
		// another address is not affected
		const elsewhere = await rig.get(`/l/${TOKEN}`, {
			headers: { "x-forwarded-for": "198.51.100.9" },
		});
		expect(elsewhere.statusCode).toBe(200);
	});

	test("good lookups do not count against the address", async () => {
		rig.fake.links.push(fileLink());
		for (let i = 0; i < 30; i++) {
			expect((await rig.get(`/l/${TOKEN}`)).statusCode).toBe(200);
		}
	});
});

describe("what a guest can put in a path", () => {
	test("traversal and odd characters in ids never reach neod", async () => {
		rig.fake.links.push(fileLink());
		const cookie = cookieOf(await rig.get(`/l/${TOKEN}`));
		const before = rig.fake.calls.length;
		for (const url of [
			`/l/${TOKEN}/item/..%2f..%2fetc%2fpasswd/content`,
			`/l/${TOKEN}/item/%2e%2e/content`,
			`/l/${TOKEN}/item/I1%2f..%2f..%2fconfig/content`,
			`/l/${TOKEN}/item/I1%00/content`,
			`/l/${TOKEN}/item/I1;x/zip`,
			`/l/${TOKEN}/item/${"i".repeat(200)}/content`,
			`/l/${TOKEN}/upload/..%2fbegin/status`,
			`/l/${TOKEN}/upload/%2e%2e/status`,
			`/l/${TOKEN}/upload/a%2fb/status`,
		]) {
			const res = await rig.get(url, { headers: { cookie } });
			expect(res.statusCode, url).toBe(404);
			expect(res.body, url).toBe(NEUTRAL_PAGE);
		}
		const sent = rig.fake.calls.slice(before).map((c) => c.url);
		expect(sent.filter((u) => u.includes(".."))).toEqual([]);
		expect(sent).toEqual([]);
	});

	test("the path of a call to neod is built from the validated parts only", async () => {
		rig.fake.links.push(uploadLink());
		const cookie = cookieOf(await rig.get("/l/CCCCCCCCCCCCCCCCCCCCCC"));
		await rig.get(
			"/l/CCCCCCCCCCCCCCCCCCCCCC/upload/u1/chunk?offset=0&evil=../../x",
			{
				method: "PUT",
				headers: {
					cookie,
					"content-type": "application/octet-stream",
					[SHA_HEADER]: "a".repeat(64),
				},
				payload: "x",
			},
		);
		const sent = rig.fake.calls.find((c) =>
			c.url.startsWith("/upload/u1/chunk"),
		);
		expect(sent?.url).toBe("/upload/u1/chunk?offset=0");
	});

	test("a chunk needs a numeric offset, a hex SHA-256 and the right content type", async () => {
		rig.fake.links.push(uploadLink());
		const cookie = cookieOf(await rig.get("/l/CCCCCCCCCCCCCCCCCCCCCC"));
		const put = (
			query: string,
			headers: Record<string, string>,
			payload = "x",
		) =>
			rig.get(`/l/CCCCCCCCCCCCCCCCCCCCCC/upload/u1/chunk${query}`, {
				method: "PUT",
				headers: { cookie, ...headers },
				payload,
			});
		const ok = {
			"content-type": "application/octet-stream",
			[SHA_HEADER]: "a".repeat(64),
		};
		expect((await put("?offset=-1", ok)).statusCode).toBe(400);
		expect((await put("?offset=1e9", ok)).statusCode).toBe(400);
		expect((await put("", ok)).statusCode).toBe(400);
		expect(
			(await put("?offset=0", { ...ok, [SHA_HEADER]: "xyz" })).statusCode,
		).toBe(400);
		expect(
			(await put("?offset=0", { "content-type": "application/octet-stream" }))
				.statusCode,
		).toBe(400);
		expect(
			(await put("?offset=0", { ...ok, "content-type": "text/plain" }))
				.statusCode,
		).toBe(415);
		expect(
			(
				await put(
					"?offset=0",
					{ ...ok, "content-type": "application/json" },
					"{}",
				)
			).statusCode,
		).toBe(415);
		const chunkCalls = rig.fake.calls.filter((c) => c.url.includes("/chunk"));
		expect(chunkCalls).toEqual([]);
	});
});

describe("names", () => {
	test("a name with markup or line breaks is escaped in the page and encoded in the header", async () => {
		const name = '"><script>alert(1)</script>\r\nX-Evil: 1';
		rig.fake.links.push(
			fileLink({
				title: name,
				item: { id: "I1", name, kind: "file", data: Buffer.from("x") },
			}),
		);
		const page = await rig.get(`/l/${TOKEN}`);
		expect(page.body).not.toContain("<script>alert");
		expect(page.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		const header = contentDisposition(name);
		expect(header).not.toMatch(/[\r\n]/);
		expect(header).toContain("filename*=UTF-8''");
	});
});

describe("the grant", () => {
	test("the cookie of link A does not open link B's item", async () => {
		rig.fake.links.push(fileLink(), otherLink());
		const cookieA = cookieOf(await rig.get(`/l/${TOKEN}`));
		const res = await rig.get(`/l/${OTHER}/item/I2/content`, {
			headers: { cookie: cookieA },
		});
		expect(res.statusCode).toBe(404);
		expect(res.body).toBe(NEUTRAL_PAGE);
		// and the other way round for a link of another kind
		rig.fake.links.push(uploadLink());
		const upload = await rig.get("/l/CCCCCCCCCCCCCCCCCCCCCC/upload/begin", {
			method: "POST",
			headers: { cookie: cookieA, "content-type": "application/json" },
			payload: JSON.stringify({ name: "a", size: 1, kind: "file" }),
		});
		expect(upload.statusCode).toBe(404);
		expect(upload.body).toBe(NEUTRAL_PAGE);
	});

	test("a malformed or doubled cookie is no grant", async () => {
		rig.fake.links.push(fileLink());
		const good = cookieOf(await rig.get(`/l/${TOKEN}`));
		for (const cookie of [
			"drop_grant=",
			"drop_grant=junk",
			`drop_grant=${"a".repeat(5000)}`,
			"other=gL1.signature0123",
			`${good}x`,
		]) {
			const res = await rig.get(`/l/${TOKEN}/item/I1/content`, {
				headers: { cookie },
			});
			expect(res.statusCode, cookie.slice(0, 40)).toBe(404);
		}
	});

	test("the grant never appears in a response body", async () => {
		rig.fake.links.push(fileLink(), uploadLink());
		for (const url of [`/l/${TOKEN}`, "/l/CCCCCCCCCCCCCCCCCCCCCC"]) {
			const res = await rig.get(url);
			expect(res.body).not.toContain("signature0123");
		}
	});
});

const lookupIpOf = (peer: string, forwarded?: string) =>
	lookupIpWith(peer, forwarded, "unix");

async function lookupIpWith(
	peer: string,
	forwarded: string | undefined,
	trustForwardedFrom: "unix" | "loopback" | undefined,
): Promise<string | string[] | undefined> {
	const own = await startPublic({
		peerOf: () => peer,
		...(trustForwardedFrom ? { trustForwardedFrom } : {}),
	});
	try {
		own.fake.links.push(fileLink());
		await own.app.inject({
			method: "GET",
			url: `/l/${TOKEN}`,
			headers: {
				host: "drop.example.test",
				...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }),
			},
		});
		return own.fake.calls.find((c) => c.url === "/resolve")?.headers[
			"x-drop-client-ip"
		];
	} finally {
		await own.close();
	}
}

describe("the address of the guest", () => {
	const lookupIp = (peer: string, forwarded?: string) =>
		lookupIpWith(peer, forwarded, undefined);

	test("is Caddy's single X-Forwarded-For value when the peer is loopback", async () => {
		expect(await lookupIp("127.0.0.1", "203.0.113.7")).toBe("203.0.113.7");
		expect(await lookupIp("::1", "2001:db8::7")).toBe("2001:db8::7");
		expect(await lookupIp("::ffff:127.0.0.1", "203.0.113.7")).toBe(
			"203.0.113.7",
		);
	});

	test("is the peer's own address when the peer is not loopback: the header is ignored", async () => {
		expect(await lookupIp("198.51.100.5", "203.0.113.7")).toBe("198.51.100.5");
		expect(await lookupIp("::ffff:198.51.100.5", "203.0.113.7")).toBe(
			"198.51.100.5",
		);
	});

	test("a list, a name or nothing in X-Forwarded-For is not taken", async () => {
		expect(await lookupIp("127.0.0.1", "203.0.113.7, 10.0.0.1")).toBe(
			"127.0.0.1",
		);
		expect(await lookupIp("127.0.0.1", "not-an-address")).toBe("127.0.0.1");
		expect(await lookupIp("127.0.0.1")).toBe("127.0.0.1");
	});
});

describe("the address of the guest when the peer is a unix socket (the unit)", () => {
	// A connection on the unit's socket has no IP peer: remoteAddress is empty, and the only thing that can connect is Caddy.
	test("is Caddy's single X-Forwarded-For value", async () => {
		expect(await lookupIpOf("", "203.0.113.7")).toBe("203.0.113.7");
		expect(await lookupIpOf("", "2001:db8::7")).toBe("2001:db8::7");
	});

	test("a list, a name or nothing in X-Forwarded-For is not taken: the neutral address", async () => {
		expect(await lookupIpOf("", "203.0.113.7, 10.0.0.1")).toBe("0.0.0.0");
		expect(await lookupIpOf("", "not-an-address")).toBe("0.0.0.0");
		expect(await lookupIpOf("")).toBe("0.0.0.0");
	});

	test("an IP peer is nobody to believe: loopback included, its own address is used", async () => {
		expect(await lookupIpOf("127.0.0.1", "203.0.113.7")).toBe("127.0.0.1");
		expect(await lookupIpOf("198.51.100.5", "203.0.113.7")).toBe(
			"198.51.100.5",
		);
	});
});

describe("sizes and time", () => {
	/** A request on a real socket, so that what is sent is exactly what the test says. */
	async function listening(
		timeouts?: Parameters<typeof startPublic>[0],
	): Promise<{ port: number; stop: () => Promise<void> }> {
		const own = await startPublic(timeouts);
		await own.app.listen({ port: 0, host: "127.0.0.1" });
		return {
			port: (own.app.server.address() as AddressInfo).port,
			stop: () => own.close(),
		};
	}

	test("a body over the limit of its route is refused: 413 and the same page", async () => {
		const { port, stop } = await listening();
		try {
			const send = (
				path: string,
				method: string,
				headers: Record<string, string>,
			) =>
				new Promise<{ status: number; body: string }>((resolve, reject) => {
					const req = httpRequest(
						{
							port,
							host: "127.0.0.1",
							path,
							method,
							headers: { host: "drop.example.test", ...headers },
						},
						(res) => {
							let body = "";
							res.on("data", (c) => {
								body += c;
							});
							res.on("end", () =>
								resolve({ status: res.statusCode ?? 0, body }),
							);
						},
					);
					req.on("error", reject);
					// the body is announced, never sent: the refusal must not wait for it
					req.flushHeaders();
				});
			const bigChunk = await send(
				"/l/CCCCCCCCCCCCCCCCCCCCCC/upload/u1/chunk?offset=0",
				"PUT",
				{
					"content-type": "application/octet-stream",
					"content-length": String(60 * 1024 * 1024),
					[SHA_HEADER]: "a".repeat(64),
				},
			);
			expect(bigChunk.status).toBe(413);
			expect(bigChunk.body).toBe(NEUTRAL_PAGE);
			const bigForm = await send("/l/CCCCCCCCCCCCCCCCCCCCCC/password", "POST", {
				"content-type": "application/x-www-form-urlencoded",
				"content-length": "100000",
			});
			expect(bigForm.status).toBe(413);
			const bigBegin = await send(
				"/l/CCCCCCCCCCCCCCCCCCCCCC/upload/begin",
				"POST",
				{
					"content-type": "application/json",
					"content-length": "100000",
				},
			);
			expect(bigBegin.status).toBe(413);
		} finally {
			await stop();
		}
	});

	test("a request that is too slow is ended: headers that never finish, and a body that trickles", async () => {
		const { port, stop } = await listening({
			timeouts: {
				connectionMs: 5_000,
				requestMs: 400,
				headersMs: 400,
				checkMs: 50,
			},
		});
		try {
			const closedWithin = (data: string, trickle = false) =>
				new Promise<number>((resolve, reject) => {
					const start = Date.now();
					const socket = createConnection({ port, host: "127.0.0.1" });
					socket.on("error", () => {});
					socket.resume();
					socket.on("close", () => resolve(Date.now() - start));
					socket.write(data);
					if (trickle) {
						const timer = setInterval(() => socket.write("x"), 100);
						socket.on("close", () => clearInterval(timer));
					}
					setTimeout(() => {
						socket.destroy();
						reject(new Error("the server did not end the request"));
					}, 4_000);
				});
			expect(
				await closedWithin("GET /l/x HTTP/1.1\r\nHost: drop.example.test\r\n"),
			).toBeLessThan(3_000);
			// a body that arrives a byte at a time, never finishing
			expect(
				await closedWithin(
					"POST /l/CCCCCCCCCCCCCCCCCCCCCC/upload/begin HTTP/1.1\r\nHost: drop.example.test\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n",
					true,
				),
			).toBeLessThan(3_000);
		} finally {
			await stop();
		}
	});
});

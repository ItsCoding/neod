import { connect } from "node:net";
import { createHost } from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createSignInApp } from "./app-login/host.js";
import type { AppLoginState } from "./app-login/state.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { createIngressApp } from "./ingress/app.js";

// An app on a neighbour name can set cookies for the whole zone, and the browser sends them to the panel and the sign-in
// host too. Both take 64 KiB of request headers; past that the answer is a page that says so and removes neod's own
// cookies there, not a bare error.

const open: { close(): Promise<unknown> | unknown }[] = [];
afterEach(async () => {
	for (const item of open.splice(0).reverse()) await item.close();
});

async function port(app: FastifyInstance): Promise<number> {
	open.push(app);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const address = app.server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	return address.port;
}

/** One request as it goes over the wire; resolves with everything the server answered. */
function send(to: number, head: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(to, "127.0.0.1");
		let answer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			answer += chunk;
		});
		// A server that stops reading may reset the rest of what is sent: what it answered still counts.
		socket.on("error", (error) => {
			if (!answer) reject(error);
		});
		socket.on("close", () => resolve(answer));
		socket.write(head);
	});
}

/** `count` cookies of the largest size a browser keeps, as a neighbour app would set them. */
const jar = (count: number) =>
	Array.from(
		{ length: count },
		(_, i) => `junk${i}=${"x".repeat(4096 - `junk${i}=`.length)}`,
	).join("; ");

const get = (path: string, cookie: string, more = "") =>
	`GET ${path} HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\nCookie: ${cookie}\r\n${more}\r\n`;

const status = (answer: string) => answer.slice(0, answer.indexOf("\r\n"));
const setCookies = (answer: string) =>
	answer
		.slice(0, answer.indexOf("\r\n\r\n"))
		.split("\r\n")
		.filter((line) => line.toLowerCase().startsWith("set-cookie:"))
		.map((line) => line.slice("set-cookie:".length).trim());

async function panel(features: string[] = ["app-login"]): Promise<number> {
	const db = openDb(":memory:");
	runMigrations(db);
	open.push({ close: () => db.$client.close() });
	const app = await createApp({
		db,
		auth: createAuth(db, { now: () => Date.now() }),
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => Date.now(),
		config: {
			port: 8080,
			origins: ["http://127.0.0.1:8080"],
			features: features as never,
			version: "9.9.9",
			cookieSecure: "auto",
		},
	});
	return port(app);
}

async function ingress(largeHeaders = true): Promise<number> {
	return port(
		await createIngressApp({
			largeHeaders,
			hooks: {
				handleHook: async () => ({
					status: 202,
					body: { result: "queued" },
					hookId: "h".repeat(22),
				}),
			},
			clock: () => 0,
			audit: () => {},
		}),
	);
}

/** Only what the request reaches before the parser gives up on it: nothing of the state is read. */
const signInHost = async () =>
	port(
		await createSignInApp({
			loginHost: () => "example.com",
		} as unknown as AppLoginState),
	);

const PANEL_COOKIES = ["__Host-neo_session", "neo_session"];
const hosts: [string, () => Promise<number>, string, string[]][] = [
	["the panel", panel, "/healthz", PANEL_COOKIES],
	["the panel through the tunnel", ingress, "/healthz", PANEL_COOKIES],
	["the sign-in host", signInHost, "/start", ["__Host-neo_way"]],
];

describe.each(hosts)("%s", (_name, start, path, cookies) => {
	test("takes a large cookie header from neighbour apps", async () => {
		const answer = await send(await start(), get(path, jar(15)));
		expect(status(answer)).not.toContain("431");
		expect(status(answer)).toMatch(/^HTTP\/1\.1 \d{3} /);
	});

	// 180 cookies of 4 KiB: what one browser keeps for one domain at the most.
	test("answers a full cookie jar with a page that removes neod's own cookies", async () => {
		const answer = await send(await start(), get(path, jar(180)));
		expect(status(answer)).toBe("HTTP/1.1 431 Request Header Fields Too Large");
		expect(setCookies(answer).map((c) => c.split("=")[0])).toEqual(cookies);
		for (const cookie of setCookies(answer)) {
			expect(cookie).toContain("Max-Age=0");
			expect(cookie).toContain("Path=/");
			expect(cookie).not.toContain("Domain=");
			if (cookie.startsWith("__Host-")) expect(cookie).toContain("Secure");
		}
		const head = answer.slice(0, answer.indexOf("\r\n\r\n")).toLowerCase();
		expect(head).toContain("content-type: text/html; charset=utf-8");
		expect(head).toContain("cache-control: no-store");
		expect(head).toContain("referrer-policy: no-referrer");
		expect(head).toContain("frame-ancestors 'none'");
		const body = answer.slice(answer.indexOf("\r\n\r\n") + 4);
		expect(body).toContain("<!doctype html>");
		expect(body).toContain("cookies");
		expect(body).not.toContain("<script");
		expect(body).not.toContain("junk");
		expect(head).toContain(`content-length: ${Buffer.byteLength(body)}`);
	});

	// A link from any site can be that long; it must not be a way to sign the owner out. All but the first length arrive in
	// one piece with the headers after them; just past the limit it is one of those, with a `; ` of its own, that no
	// longer fits.
	test.each([200_000, 66_000, 65_505, 65_490, 65_470])(
		"removes no cookie for an address of %i characters",
		async (length) => {
			const answer = await send(
				await start(),
				get(
					`${path}?x=${"a".repeat(length)}`,
					"junk=1; other=2",
					"User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36\r\n",
				),
			);
			expect(status(answer)).toBe(
				"HTTP/1.1 431 Request Header Fields Too Large",
			);
			expect(setCookies(answer)).toEqual([]);
		},
	);
});

test("a request that is no HTTP is refused as before", async () => {
	const answer = await send(await panel(), "nonsense\r\n\r\n");
	expect(status(answer)).toBe("HTTP/1.1 400 Bad Request");
});

describe("without sign-in to apps", () => {
	test.each([
		["the panel", () => panel([])],
		["the panel through the tunnel", () => ingress(false)],
	])("%s keeps Node's own limit and answer", async (_name, start) => {
		const answer = await send(await start(), get("/healthz", jar(15)));
		expect(status(answer)).toBe("HTTP/1.1 431 Request Header Fields Too Large");
		expect(setCookies(answer)).toEqual([]);
		expect(answer).not.toContain("Too much to read");
	});
});

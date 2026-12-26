import { createHash } from "node:crypto";
import type { GatewayRoute } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ServiceGrants } from "./grants.js";
import { createServiceAuthApp } from "./listener.js";

const HOST = "notes.lab.example.test";
const PANEL = "https://neo.lab.example.test";
const NAMES = { base: "example.test", sub: "lab" } as const;

let app: FastifyInstance;
let now: number;
let live: Set<string>;
let routes: GatewayRoute[];
let grants: ServiceGrants;
let audited: { reason: string; ip: string }[];
let origins: string[];

const route = (over: Partial<GatewayRoute> = {}): GatewayRoute => ({
	id: "aaaaaaaaaaaa",
	label: "notes",
	listener: "internal",
	owner: { kind: "stack", id: "notes" },
	upstream: {
		host: "172.30.1.2",
		port: 80,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	auth: "neo",
	createdAt: 1,
	updatedAt: 1,
	...over,
});

beforeEach(async () => {
	now = 1_000_000;
	live = new Set(["s1"]);
	routes = [route()];
	audited = [];
	origins = [PANEL];
	grants = new ServiceGrants({
		clock: () => now,
		routes: () => routes,
		names: () => NAMES,
		isLive: (id) => live.has(id),
	});
	app = await createServiceAuthApp({
		grants,
		panelOrigins: () => origins,
		audit: (reason, ip) => audited.push({ reason, ip }),
	});
});
afterEach(async () => {
	await app.close();
});

/** What Caddy writes on a request to the listener. */
const caddy = (over: Record<string, string> = {}) => ({
	"x-neo-listener": "svc-auth",
	"x-forwarded-for": "192.168.1.77",
	"x-forwarded-host": HOST,
	...over,
});

const ticket = () => {
	const issued = grants.issueTicket(
		"s1",
		now + 30 * 24 * 3_600_000,
		"aaaaaaaaaaaa",
	);
	if (!issued) throw new Error("no ticket");
	return issued.ticket;
};

const enter = (query: string, headers: Record<string, string> = caddy()) =>
	app.inject({
		method: "GET",
		url: `/.well-known/neo-desktop/enter?${query}`,
		headers,
	});

/** Signs in through the listener and returns the cookie header a browser would send. */
async function cookie(): Promise<string> {
	const res = await enter(`t=${ticket()}&next=%2F`);
	expect(res.statusCode).toBe(302);
	return String(res.headers["set-cookie"]).split(";")[0] ?? "";
}

const check = (headers: Record<string, string> = {}) =>
	app.inject({
		method: "GET",
		url: "/check?x=1",
		headers: {
			...caddy(),
			"x-forwarded-method": "GET",
			"x-forwarded-upgrade": "",
			"x-forwarded-uri": "/index.html",
			"sec-fetch-site": "same-origin",
			...headers,
		},
	});

/** Every denial goes to the client verbatim: it must not be cacheable and may be framed by the panel only. */
function expectClientSafe(res: Awaited<ReturnType<typeof check>>) {
	expect(res.headers["cache-control"]).toBe("no-store");
	const csp = String(res.headers["content-security-policy"]);
	expect(csp).toContain(`frame-ancestors ${PANEL}`);
	expect(csp).toContain("default-src 'none'");
	expect(res.headers["x-content-type-options"]).toBe("nosniff");
	expect(res.headers["referrer-policy"]).toBe("no-referrer");
}

describe("who may talk to the listener", () => {
	test("a request without X-Neo-Listener: svc-auth is 403 on every path, and reaches no handler", async () => {
		for (const headers of [
			{},
			{ "x-neo-listener": "internal" },
			{ "x-neo-listener": "tunnel" },
			{ "x-neo-listener": "Svc-Auth" },
			{ "x-neo-listener": "svc-auth, tunnel" },
			{ "x-neo-listener": "" },
		]) {
			for (const url of [
				"/check",
				`/.well-known/neo-desktop/enter?t=${ticket()}`,
				"/",
				"/trpc/health.ping",
			]) {
				const res = await app.inject({
					method: "GET",
					url,
					headers: { "x-forwarded-host": HOST, ...headers },
				});
				expect(res.statusCode, `${url} ${JSON.stringify(headers)}`).toBe(403);
			}
		}
		// a ticket that was only tried without the header is still good
		expect(grants.count("s1").tickets).toBeGreaterThan(0);
		expect(audited).toEqual([]);
	});

	test("everything but /check and enter is 404, with the verbatim-safe headers", async () => {
		for (const [method, url] of [
			["GET", "/"],
			["GET", "/check/x"],
			["GET", "/.well-known/neo-desktop/"],
			["GET", "/.well-known/neo-desktop/other"],
			["POST", "/check"],
			["POST", "/.well-known/neo-desktop/enter"],
			["PUT", "/check"],
			["DELETE", "/.well-known/neo-desktop/enter"],
		] as const) {
			const res = await app.inject({ method, url, headers: caddy() });
			expect(res.statusCode, `${method} ${url}`).toBe(404);
			expectClientSafe(res);
		}
	});
});

describe("an app opened over another network than neod", () => {
	const WORDS = "was opened over another network than neod";

	test("is told so where the ticket is refused, as a page and as text", async () => {
		grants.enter = () => ({ ok: false, reason: "other-network" });
		const plain = await enter(`t=${ticket()}`);
		expect(plain.statusCode).toBe(403);
		expect(plain.body).toContain(WORDS);
		const html = await enter(
			`t=${ticket()}`,
			caddy({ accept: "text/html,*/*;q=0.8" }),
		);
		expect(html.body).toContain(WORDS);
		expectClientSafe(html);
	});

	test("is told so where a grant does not count from there", async () => {
		grants.check = () => ({
			ok: false,
			reason: "other-network",
			status: 401,
			clearCookie: false,
		});
		const res = await check();
		expect(res.statusCode).toBe(401);
		expect(res.body).toContain(WORDS);
	});
});

describe("when something inside breaks", () => {
	test("an exception in a handler is a closed 403 that still carries the verbatim-safe headers, never a body that says why", async () => {
		const original = grants.check.bind(grants);
		grants.check = () => {
			throw new Error("boom: secret detail");
		};
		const res = await check();
		grants.check = original;
		expect(res.statusCode).toBe(403);
		expectClientSafe(res);
		expect(res.body).not.toContain("boom");
		const enterBroken = (() => {
			grants.enter = () => {
				throw new Error("boom");
			};
			return enter(`t=${ticket()}`);
		})();
		const e = await enterBroken;
		expect(e.statusCode).toBe(403);
		expectClientSafe(e);
		expect(e.headers["set-cookie"]).toBeUndefined();
	});
});

describe("GET /check", () => {
	test("a good grant is 204 with no body", async () => {
		const c = await cookie();
		const res = await check({ cookie: c });
		expect(res.statusCode).toBe(204);
		expect(res.body).toBe("");
	});

	test("no grant is a 401 page whose script is allowed by its hash and tells only the panel", async () => {
		const res = await check();
		expect(res.statusCode).toBe(401);
		expectClientSafe(res);
		expect(String(res.headers["content-type"])).toContain("text/html");
		const script = /<script>([\s\S]*)<\/script>/.exec(res.body)?.[1] ?? "";
		expect(script).toContain(`{type:"neo-svc-auth"}`);
		expect(script).toContain(JSON.stringify([PANEL]));
		// no wildcard target origin
		expect(script).not.toContain('"*"');
		const hash = createHash("sha256").update(script).digest("base64");
		expect(String(res.headers["content-security-policy"])).toBe(
			`default-src 'none'; script-src 'sha256-${hash}'; style-src-attr 'unsafe-inline'; frame-ancestors ${PANEL}`,
		);
		// exactly one script, and nothing else the policy would have to allow: styles are attributes, no handler attribute
		expect(res.body.match(/<script/g)).toHaveLength(1);
		expect(res.body).not.toMatch(/<(img|link|iframe|style|form)|\son[a-z]+=/i);
		expect(res.body).toContain("Open this app from the neod desktop");
	});

	test("a refusal is a styled page for a browser and the old short text for anything else; the 401 is always the page", async () => {
		const gate = { cookie: await cookie(), "sec-fetch-site": "cross-site" };
		const plain = await check(gate);
		expect(plain.statusCode).toBe(403);
		expect(plain.headers["content-type"]).toContain("text/plain");
		expect(plain.body).toBe("Refused by neod");
		const html = await check({ ...gate, accept: "text/html,*/*;q=0.8" });
		expect(html.statusCode).toBe(403);
		expectClientSafe(html);
		expect(html.headers["content-type"]).toContain("text/html");
		expect(html.body).toContain("Refused by neod");
		// the host it was told, escaped, and nothing else of the request; no script in a 403
		expect(html.body).toContain("<main");
		expect(html.body).not.toContain("<script");
		expect(html.headers.vary).toBe("Accept");
		// no grant: the page, whatever the client accepts
		const unauth = await check({ accept: "*/*" });
		expect(unauth.statusCode).toBe(401);
		expect(unauth.headers["content-type"]).toContain("text/html");
	});

	test("with a published panel name the script posts to each origin and the policy lists both", async () => {
		origins = [PANEL, "https://neo.example.test"];
		const res = await check();
		const script = /<script>([\s\S]*)<\/script>/.exec(res.body)?.[1] ?? "";
		const hash = createHash("sha256").update(script).digest("base64");
		expect(res.headers["content-security-policy"]).toBe(
			`default-src 'none'; script-src 'sha256-${hash}'; style-src-attr 'unsafe-inline'; frame-ancestors ${PANEL} https://neo.example.test`,
		);
	});

	test("with no panel origin the denial may be framed by nobody", async () => {
		origins = [];
		const res = await check();
		expect(String(res.headers["content-security-policy"])).toContain(
			"frame-ancestors 'none'",
		);
	});

	test("a dead grant also clears the browser's cookie; a gate refusal does not", async () => {
		const c = await cookie();
		const gate = await check({ cookie: c, "sec-fetch-site": "cross-site" });
		expect(gate.statusCode).toBe(403);
		expectClientSafe(gate);
		expect(gate.headers["set-cookie"]).toBeUndefined();
		expect(gate.headers["content-type"]).toContain("text/plain");
		live.delete("s1");
		const dead = await check({ cookie: c });
		expect(dead.statusCode).toBe(401);
		expect(dead.headers["set-cookie"]).toBe(
			"__Host-neo_svc=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0",
		);
	});

	test("the host, method and upgrade come from the X-Forwarded-* headers only", async () => {
		const c = await cookie();
		// the request line and the Host header say another host, a POST and no upgrade: they are not read
		const res = await app.inject({
			method: "GET",
			url: "/check",
			headers: {
				...caddy(),
				host: "evil.example.test",
				"x-forwarded-method": "POST",
				"x-forwarded-upgrade": "",
				cookie: c,
				"sec-fetch-site": "same-site",
			},
		});
		// the forwarded method is POST: same-site is refused as an unsafe request
		expect(res.statusCode).toBe(403);
		expect(res.headers["x-neo-deny-reason"]).toBe("fetch-metadata-unsafe");
		const other = await check({
			cookie: c,
			"x-forwarded-host": "other.lab.example.test",
		});
		expect(other.statusCode).toBe(401);
		expect(other.headers["x-neo-deny-reason"]).toBe("wrong-host");
	});

	test("a non-empty X-Forwarded-Upgrade makes it an upgrade; a missing one is a bad request", async () => {
		const c = await cookie();
		const sameSiteGet = await check({
			cookie: c,
			"sec-fetch-site": "same-site",
			"sec-fetch-mode": "navigate",
		});
		expect(sameSiteGet.statusCode).toBe(204);
		const ws = await check({
			cookie: c,
			"x-forwarded-upgrade": "websocket",
			"sec-fetch-site": "same-site",
			"sec-fetch-mode": "navigate",
		});
		expect(ws.statusCode).toBe(403);
		expect(ws.headers["x-neo-deny-reason"]).toBe("fetch-metadata-unsafe");
		const wsOk = await check({
			cookie: c,
			"x-forwarded-upgrade": "websocket",
		});
		expect(wsOk.statusCode).toBe(204);
		// no upgrade header at all: Caddy always writes it (empty), so this is not Caddy
		const missing = await app.inject({
			method: "GET",
			url: "/check",
			headers: { ...caddy(), "x-forwarded-method": "GET", cookie: c },
		});
		expect(missing.statusCode).toBe(403);
		expect(missing.headers["x-neo-deny-reason"]).toBe("bad-request");
	});

	test("a bad or missing forwarded host or method is 403 bad-request", async () => {
		for (const headers of [
			{ "x-forwarded-host": "" },
			{ "x-forwarded-host": "a b" },
			{ "x-forwarded-host": "evil.test/x" },
			{ "x-forwarded-host": "a".repeat(300) },
			{ "x-forwarded-method": "" },
			{ "x-forwarded-method": "G;T" },
		] as Record<string, string>[]) {
			const res = await check(headers);
			expect(res.statusCode, JSON.stringify(headers)).toBe(403);
			expectClientSafe(res);
		}
	});

	test("duplicate Cookie header lines are joined by Node; the grant twice is a denial", async () => {
		const c = await cookie();
		const res = await app.inject({
			method: "GET",
			url: "/check",
			headers: {
				...caddy(),
				"x-forwarded-method": "GET",
				"x-forwarded-upgrade": "",
				"sec-fetch-site": "same-origin",
				cookie: [c, c] as unknown as string,
			},
		});
		expect(res.statusCode).toBe(401);
		expect(res.headers["x-neo-deny-reason"]).toBe("duplicate-grant");
	});

	test("denials say why in a header for the tests, not in the body", async () => {
		const res = await check();
		expect(res.headers["x-neo-deny-reason"]).toBe("no-grant");
		expect(res.body).not.toContain("no-grant");
	});
});

describe("GET /.well-known/neo-desktop/enter", () => {
	test("a ticket becomes a host-only, Secure, HttpOnly, SameSite=Strict grant cookie and a redirect into the app", async () => {
		const res = await enter(`t=${ticket()}&next=%2Fdashboard%3Fa%3D1`);
		expect(res.statusCode).toBe(302);
		expect(res.headers.location).toBe("/dashboard?a=1");
		expect(res.headers["referrer-policy"]).toBe("no-referrer");
		expect(res.headers["cache-control"]).toBe("no-store");
		const setCookie = String(res.headers["set-cookie"]);
		expect(setCookie).toMatch(
			/^__Host-neo_svc=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/,
		);
		// a `__Host-` cookie: no Domain, Path=/, Secure
		expect(setCookie).not.toMatch(/domain/i);
		// and the grant works at once
		const grant = setCookie.split(";")[0] ?? "";
		expect((await check({ cookie: grant })).statusCode).toBe(204);
		expect(audited).toEqual([]);
	});

	test("next defaults to /", async () => {
		const res = await enter(`t=${ticket()}`);
		expect(res.statusCode).toBe(302);
		expect(res.headers.location).toBe("/");
	});

	test("the redirect target is a path of the app: //evil, /\\evil, other origins and control characters are refused", async () => {
		for (const next of [
			"//evil.test",
			"//evil.test/x",
			"/\\evil.test",
			"/\\\\evil.test",
			"https://evil.test/",
			"http://evil.test",
			"evil",
			"",
			"javascript:alert(1)",
			"/ok\nSet-Cookie: x=1",
			"/ok\r\nx: y",
			"/a\tb",
			"/a\u0000b",
			"/a\\b",
			"/日本",
			"/é",
			`/${"a".repeat(2100)}`,
		]) {
			const t = ticket();
			const res = await enter(`t=${t}&next=${encodeURIComponent(next)}`);
			expect(res.statusCode, JSON.stringify(next)).toBe(403);
			expect(res.headers.location).toBeUndefined();
			expect(res.headers["set-cookie"]).toBeUndefined();
			expectClientSafe(res);
			// the ticket was not spent on a mangled link
			expect((await enter(`t=${t}&next=%2F`)).statusCode).toBe(302);
		}
		expect(audited.every((a) => a.reason === "bad-next")).toBe(true);
		expect(audited.length).toBeGreaterThan(10);
	});

	test("next given twice, or an array, is refused", async () => {
		const res = await enter(`t=${ticket()}&next=%2Fa&next=%2F%2Fevil`);
		expect(res.statusCode).toBe(403);
		const res2 = await enter(`t=${ticket()}&t=${ticket()}`);
		expect(res2.statusCode).toBe(403);
	});

	test("a path with a query and a fragment-like text is passed through unchanged", async () => {
		const res = await enter(`t=${ticket()}&next=%2Fa%2Fb%3Fx%3D%2F%2Fy%23z`);
		expect(res.headers.location).toBe("/a/b?x=//y#z");
	});

	test("a used, unknown, expired, malformed or wrong-host ticket is 403 and audited with the client address", async () => {
		const t = ticket();
		expect((await enter(`t=${t}`)).statusCode).toBe(302);
		expect(audited).toEqual([]);
		const again = await enter(`t=${t}`);
		expect(again.statusCode).toBe(403);
		expectClientSafe(again);
		expect(again.headers["set-cookie"]).toBeUndefined();
		// not an HTML page with a script: the failure page of a frame has no script at all
		expect(String(again.headers["content-security-policy"])).not.toContain(
			"script-src",
		);
		const stale = ticket();
		now += 31_000;
		await enter(`t=${stale}`);
		await enter("t=short");
		await enter("");
		await enter(
			`t=${ticket()}`,
			caddy({ "x-forwarded-host": "other.lab.example.test" }),
		);
		expect(audited.map((a) => a.reason)).toEqual([
			"unknown-ticket",
			"expired-ticket",
			"bad-ticket",
			"bad-ticket",
			"wrong-host",
		]);
		expect(audited.every((a) => a.ip === "192.168.1.77")).toBe(true);
	});

	test("a ticket of a session that ended, or of a route switched to none, makes no grant", async () => {
		live.delete("s1");
		const a = await enter(`t=${ticket()}`);
		expect(a.statusCode).toBe(403);
		expect(a.headers["set-cookie"]).toBeUndefined();
		live.add("s1");
		const t = ticket();
		routes = [route({ auth: "none" })];
		const b = await enter(`t=${t}`);
		expect(b.statusCode).toBe(403);
		expect(b.headers["set-cookie"]).toBeUndefined();
		expect(audited.map((x) => x.reason)).toEqual([
			"session-ended",
			"route-not-neo",
		]);
	});

	test("the host of the grant is the forwarded host, not the Host header", async () => {
		const res = await enter(`t=${ticket()}`, {
			...caddy(),
			host: "other.lab.example.test",
		});
		expect(res.statusCode).toBe(302);
		const grant = String(res.headers["set-cookie"]).split(";")[0] ?? "";
		expect((await check({ cookie: grant })).statusCode).toBe(204);
		expect(
			(
				await check({
					cookie: grant,
					"x-forwarded-host": "other.lab.example.test",
				})
			).statusCode,
		).toBe(401);
	});

	test("the audit never contains the ticket or the next target", async () => {
		await enter(
			"t=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&next=%2Fsecret-path",
		);
		await enter(`t=${ticket()}&next=%2F%2Fevil`);
		expect(JSON.stringify(audited)).not.toMatch(/AAAAAAAA|secret-path|evil/);
	});
});

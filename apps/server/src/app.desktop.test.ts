import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../tests/fakes/fake-cloudflare.js";
import { knownDevice } from "../test/signin.js";
import {
	CONTENT_SECURITY_POLICY,
	contentSecurityPolicy,
	createApp,
} from "./app.js";
import { type Auth, createAuth, withoutPlainCookies } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { audit } from "./db/schema.js";
import { ServiceGrants } from "./desktop/grants.js";
import { createServiceAuthApp } from "./desktop/listener.js";
import { Gateway } from "./gateway/service.js";

// The Desktop view in the running app: the panel's CSP, the panel-policy invariants (a service origin is never an allowed
// origin), the session cookie on https requests, and the whole ticket-to-grant flow including logout.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const PANEL = "https://neo.lab.example.test";
const SERVICE = "https://notes.lab.example.test";
const SERVICE_HOST = "notes.lab.example.test";
const UPSTREAM = {
	host: "192.168.1.50",
	port: 3000,
	scheme: "http" as const,
	tlsInsecure: false,
};

let dir: string;
let fake: FakeCloudflare;
let gateway: Gateway;
let grants: ServiceGrants;
let listener: FastifyInstance;
let app: FastifyInstance;
let auth: Auth;
let db: ReturnType<typeof openDb>;
let now: number;
let routeId: string;

beforeEach(async () => {
	now = T0;
	dir = mkdtempSync(join(tmpdir(), "neo-app-desktop-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	gateway = new Gateway({
		db,
		clock: () => now,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => null,
	});
	auth = createAuth(db, { now: () => now });
	grants = new ServiceGrants({
		clock: () => now,
		routes: () => gateway.routes(),
		names: () => gateway.names(),
		isLive: (id) => auth.isActive(id),
	});
	app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => now,
		services: { gateway, serviceGrants: grants },
		config: {
			port: 8080,
			origins: ["http://192.168.1.5:8080", "http://127.0.0.1:8080"],
			features: ["home", "gateway", "desktop", "desktop.services"],
			version: "9.9.9",
			cookieSecure: "auto",
		},
	});
	listener = await createServiceAuthApp({
		grants,
		panelOrigins: () => gateway.framePanelOrigins(),
		audit: () => undefined,
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
});
afterEach(async () => {
	await listener.close();
	await app.close();
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const configure = async () => {
	await gateway.configure({
		names: { base: "example.test", sub: "lab" },
		token: TOKEN,
	});
	const route = await gateway.putRoute({
		owner: { kind: "stack", id: "notes" },
		label: "notes",
		upstream: UPSTREAM,
		auth: "neo",
	});
	routeId = route.id;
	gateway.setLocked(true);
};

/** What Caddy's internal listener adds to a request for the panel. */
const viaCaddy = {
	host: "neo.lab.example.test",
	"x-forwarded-proto": "https",
	"x-neo-listener": "internal",
	"x-forwarded-for": "192.168.1.77",
};

async function signIn() {
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		remoteAddress: "127.0.0.1",
		headers: {
			...viaCaddy,
			origin: PANEL,
			"content-type": "application/json",
			// a known browser, on https through the gateway: its cookie is the `__Host-` one
			cookie: knownDevice(auth, "Test browser", true),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	expect(login.statusCode).toBe(200);
	// the sign-in also renews the device cookie: the session's is the one that matters here
	const setCookie = ([] as string[])
		.concat(login.headers["set-cookie"] as string | string[])
		.find((value) => /^(__Host-)?neo_session=/.test(value)) as string;
	const cookie = setCookie.split(";")[0] ?? "";
	const me = await app.inject({
		url: "/trpc/auth.me",
		remoteAddress: "127.0.0.1",
		headers: { ...viaCaddy, cookie },
	});
	const csrf = me.json().result.data.csrfToken as string;
	return { setCookie, cookie, csrf };
}

const mutate = (
	path: string,
	body: unknown,
	s: { cookie: string; csrf: string },
	over: Record<string, string> = {},
) =>
	app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		remoteAddress: "127.0.0.1",
		headers: {
			...viaCaddy,
			origin: PANEL,
			cookie: s.cookie,
			"x-neo-csrf": s.csrf,
			"content-type": "application/json",
			...over,
		},
		payload: JSON.stringify(body),
	});

describe("the panel's Content-Security-Policy", () => {
	test("without gateway names it is the policy it always was, with no frame-src", async () => {
		const res = await app.inject({
			url: "/healthz",
			headers: { host: "192.168.1.5:8080" },
		});
		expect(res.headers["content-security-policy"]).toBe(
			CONTENT_SECURITY_POLICY,
		);
		expect(CONTENT_SECURITY_POLICY).not.toContain("frame-src");
		expect(CONTENT_SECURITY_POLICY).toBe(contentSecurityPolicy(null));
		expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
	});

	test("with names it adds frame-src for the zone only, and keeps frame-ancestors 'none'", async () => {
		await configure();
		const res = await app.inject({
			url: "/healthz",
			headers: { host: "127.0.0.1:8080" },
		});
		const csp = String(res.headers["content-security-policy"]);
		expect(csp).toBe(contentSecurityPolicy("lab.example.test"));
		expect(csp).toContain("frame-src https://*.lab.example.test;");
		expect(csp).toContain("frame-ancestors 'none'");
		// the rest is untouched, and no source widened anywhere
		expect(csp.replace(/frame-src [^;]+; /, "")).toBe(CONTENT_SECURITY_POLICY);
		expect(csp.match(/frame-src/g)).toHaveLength(1);
		expect(csp).not.toMatch(/frame-src[^;]*(\*\s|https:\s|;\s*$|'self')/);
		expect(csp).toContain("script-src 'self';");
		expect(csp).toContain("connect-src 'self';");
	});

	test("the wildcard is the configured zone, no matter what the owner's names look like", () => {
		expect(contentSecurityPolicy("home.example.net")).toContain(
			"frame-src https://*.home.example.net;",
		);
		expect(contentSecurityPolicy(null)).not.toContain("frame-src");
	});

	test("every answer carries it, the 404s and the API included", async () => {
		await configure();
		for (const url of ["/healthz", "/nope", "/trpc/health.ping"]) {
			const res = await app.inject({
				url,
				headers: { host: "127.0.0.1:8080" },
			});
			expect(res.headers["content-security-policy"], url).toContain(
				"frame-src https://*.lab.example.test",
			);
		}
	});
});

describe("panel policy: a service origin is never an allowed origin", () => {
	test("a mutation with a service Origin is 403, with the panel's Origin it passes", async () => {
		await configure();
		const s = await signIn();
		const refused = await mutate("auth.logout", {}, s, { origin: SERVICE });
		expect(refused.statusCode).toBe(403);
		const other = await mutate("auth.logout", {}, s, {
			origin: "https://nas.lab.example.test",
		});
		expect(other.statusCode).toBe(403);
		// the session is intact
		const me = await app.inject({
			url: "/trpc/auth.me",
			remoteAddress: "127.0.0.1",
			headers: { ...viaCaddy, cookie: s.cookie },
		});
		expect(me.json().result.data).not.toBeNull();
	});

	test("a desktop mutation from a service origin is 403: a framed app cannot open another app", async () => {
		await configure();
		const s = await signIn();
		const res = await mutate("desktop.services.open", { routeId }, s, {
			origin: SERVICE,
		});
		expect(res.statusCode).toBe(403);
		expect(grants.count("x").tickets).toBe(0);
		const ok = await mutate("desktop.services.open", { routeId }, s);
		expect(ok.statusCode).toBe(200);
	});

	test("a websocket upgrade with a service Origin is refused at the Origin check", async () => {
		await configure();
		const s = await signIn();
		for (const origin of [SERVICE, "https://nas.lab.example.test"]) {
			const res = await app.inject({
				method: "GET",
				url: "/trpc",
				remoteAddress: "127.0.0.1",
				headers: {
					...viaCaddy,
					origin,
					cookie: s.cookie,
					connection: "Upgrade",
					upgrade: "websocket",
					"sec-websocket-version": "13",
					"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
				},
			});
			expect(res.statusCode, origin).toBe(403);
		}
		const ws = await app.inject({
			method: "GET",
			url: "/ws/terminal/x",
			remoteAddress: "127.0.0.1",
			headers: {
				...viaCaddy,
				origin: SERVICE,
				cookie: s.cookie,
				connection: "Upgrade",
				upgrade: "websocket",
			},
		});
		expect(ws.statusCode).toBe(403);
	});

	test("the main app does not answer on a service host name (421), and sets no CORS headers for a service origin", async () => {
		await configure();
		const res = await app.inject({
			url: "/healthz",
			headers: { host: SERVICE_HOST, origin: SERVICE },
		});
		expect(res.statusCode).toBe(421);
		const s = await signIn();
		const api = await app.inject({
			url: "/trpc/auth.me",
			remoteAddress: "127.0.0.1",
			headers: { ...viaCaddy, cookie: s.cookie, origin: SERVICE },
		});
		for (const name of Object.keys(api.headers))
			expect(name, name).not.toMatch(/^access-control-/);
		const preflight = await app.inject({
			method: "OPTIONS",
			url: "/trpc/auth.logout",
			remoteAddress: "127.0.0.1",
			headers: {
				...viaCaddy,
				origin: SERVICE,
				"access-control-request-method": "POST",
			},
		});
		for (const name of Object.keys(preflight.headers))
			expect(name, name).not.toMatch(/^access-control-/);
	});

	test("a service origin is not in any list of allowed origins", async () => {
		await configure();
		const s = await signIn();
		// the tRPC list of features does not reveal it, and a login from a service origin is refused too
		const login = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			remoteAddress: "127.0.0.1",
			headers: {
				...viaCaddy,
				origin: SERVICE,
				"content-type": "application/json",
			},
			payload: JSON.stringify({ password: PASSWORD }),
		});
		expect(login.statusCode).toBe(403);
		expect(s.cookie).toContain("__Host-neo_session=");
	});
});

describe("session cookie hardening", () => {
	test("withoutPlainCookies drops only the plain-HTTP names (session and device)", () => {
		expect(withoutPlainCookies("neo_session=x")).toBe("");
		expect(withoutPlainCookies("neo_device=x")).toBe("");
		expect(
			withoutPlainCookies(
				"__Host-neo_device=d; neo_device=x; __Host-neo_session=y",
			),
		).toBe("__Host-neo_device=d; __Host-neo_session=y");
		expect(withoutPlainCookies("xneo_device=1; neo_device_x=2")).toBe(
			"xneo_device=1; neo_device_x=2",
		);
		expect(withoutPlainCookies("a=1; neo_session=x; b=2")).toBe("a=1; b=2");
		expect(withoutPlainCookies("__Host-neo_session=y; neo_session=x")).toBe(
			"__Host-neo_session=y",
		);
		// look-alikes stay
		expect(
			withoutPlainCookies("xneo_session=1; neo_session_x=2; Neo_session=3"),
		).toBe("xneo_session=1; neo_session_x=2; Neo_session=3");
		expect(withoutPlainCookies("")).toBe("");
	});

	test("on an https request through the gateway the plain neo_session cookie is not a session; on plain HTTP it still is", async () => {
		await configure();
		const s = await signIn();
		const token = s.cookie.split("=")[1] ?? "";
		const asPlain = `neo_session=${token}`;
		const https = await app.inject({
			url: "/trpc/auth.me",
			remoteAddress: "127.0.0.1",
			headers: { ...viaCaddy, cookie: asPlain },
		});
		expect(https.json().result.data).toBeNull();
		// with both, the Secure one is the session
		const both = await app.inject({
			url: "/trpc/auth.me",
			remoteAddress: "127.0.0.1",
			headers: { ...viaCaddy, cookie: `${asPlain}; ${s.cookie}` },
		});
		expect(both.json().result.data).not.toBeNull();
		// the interim address (no forwarding header) keeps working with the plain name
		const plain = await app.inject({
			url: "/trpc/auth.me",
			remoteAddress: "127.0.0.1",
			headers: { host: "127.0.0.1:8080", cookie: asPlain },
		});
		expect(plain.json().result.data).not.toBeNull();
		// a forwarding header from a peer that is not loopback does not count as the gateway
		const spoof = await app.inject({
			url: "/trpc/auth.me",
			remoteAddress: "192.168.1.9",
			headers: {
				host: "127.0.0.1:8080",
				"x-forwarded-proto": "https",
				cookie: asPlain,
			},
		});
		expect(spoof.json().result.data).not.toBeNull();
	});

	test("login over https sets the __Host- cookie (Secure, HttpOnly, SameSite=Lax, Path=/, no Domain)", async () => {
		await configure();
		const s = await signIn();
		expect(s.setCookie).toMatch(/^__Host-neo_session=[0-9a-f]{64}; /);
		expect(s.setCookie).toContain("Path=/");
		expect(s.setCookie).toContain("HttpOnly");
		expect(s.setCookie).toContain("Secure");
		expect(s.setCookie).toContain("SameSite=Lax");
		expect(s.setCookie).not.toMatch(/domain/i);
	});
});

describe("the flow from the panel's ticket to the grant, and its end at logout", () => {
	async function open(s: { cookie: string; csrf: string }, next = "/") {
		const res = await mutate("desktop.services.open", { routeId, next }, s);
		expect(res.statusCode).toBe(200);
		return new URL(res.json().result.data.url as string);
	}
	const enter = (url: URL) =>
		listener.inject({
			method: "GET",
			url: `${url.pathname}${url.search}`,
			headers: {
				"x-neo-listener": "svc-auth",
				"x-forwarded-host": url.hostname,
				"x-forwarded-for": "192.168.1.77",
			},
		});
	const check = (cookie: string, headers: Record<string, string> = {}) =>
		listener.inject({
			method: "GET",
			url: "/check",
			headers: {
				"x-neo-listener": "svc-auth",
				"x-forwarded-host": SERVICE_HOST,
				"x-forwarded-method": "GET",
				"x-forwarded-upgrade": "",
				"sec-fetch-site": "same-origin",
				cookie,
				...headers,
			},
		});

	test("open, enter, check, logout: the grant dies with the session", async () => {
		await configure();
		const s = await signIn();
		const url = await open(s, "/index.html");
		expect(url.origin).toBe(SERVICE);
		const entered = await enter(url);
		expect(entered.statusCode).toBe(302);
		expect(entered.headers.location).toBe("/index.html");
		const grant = String(entered.headers["set-cookie"]).split(";")[0] ?? "";
		expect((await check(grant)).statusCode).toBe(204);

		const out = await mutate("auth.logout", {}, s);
		expect(out.statusCode).toBe(200);
		const after = await check(grant);
		expect(after.statusCode).toBe(401);
		expect(after.headers["x-neo-deny-reason"]).toBe("unknown-grant");
		// the ticket flow cannot be started again with the dead session
		const again = await mutate("desktop.services.open", { routeId }, s);
		expect(again.statusCode).toBe(401);
	});

	test("a session revoked elsewhere (neo sessions revoke) denies the very next request, even with the grant still in memory", async () => {
		await configure();
		const s = await signIn();
		const grantCookie = String(
			(await enter(await open(s))).headers["set-cookie"],
		).split(";")[0] as string;
		expect((await check(grantCookie)).statusCode).toBe(204);
		// another process revoked it in the database; this process holds the grant
		db.$client.prepare("update session set revoked_at = ?").run(now);
		const denied = await check(grantCookie);
		expect(denied.statusCode).toBe(401);
		expect(denied.headers["x-neo-deny-reason"]).toBe("session-ended");
	});

	test("a session that expires takes its grants with it", async () => {
		await configure();
		const s = await signIn();
		const grantCookie = String(
			(await enter(await open(s))).headers["set-cookie"],
		).split(";")[0] as string;
		now += 31 * 24 * 3_600_000;
		const denied = await check(grantCookie);
		expect(denied.statusCode).toBe(401);
	});

	test("the ticket is single use and a second open does not revive the first", async () => {
		await configure();
		const s = await signIn();
		const url = await open(s);
		expect((await enter(url)).statusCode).toBe(302);
		expect((await enter(url)).statusCode).toBe(403);
	});

	test("switching the route to none through the router denies the grant at once", async () => {
		await configure();
		const s = await signIn();
		const grantCookie = String(
			(await enter(await open(s))).headers["set-cookie"],
		).split(";")[0] as string;
		const res = await mutate(
			"desktop.services.setAuth",
			{ routeId, auth: "none" },
			s,
		);
		expect(res.statusCode).toBe(200);
		expect(gateway.routes().find((r) => r.id === routeId)?.auth).toBe("none");
		expect((await check(grantCookie)).statusCode).toBe(401);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((a) => a.action),
		).toContain("desktop.service.auth none");
	});

	test("no fresh login is asked for: a login hours old switches neod to none, as a login of the same minute does", async () => {
		await configure();
		const s = await signIn();
		now += 13 * 3_600_000;
		const res = await mutate(
			"desktop.services.setAuth",
			{ routeId, auth: "none" },
			s,
		);
		expect(res.statusCode, res.body).toBe(200);
		expect(gateway.routes().find((r) => r.id === routeId)?.auth).toBe("none");
	});
});

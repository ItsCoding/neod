import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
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
import { openAccess } from "../test/access-open.js";
import { knownDevice, sessionCookieOf, sessionOn } from "../test/signin.js";
import { PRESET, writePolicy } from "./access/policy.js";
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { CloudflareService } from "./cloudflare/service.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { Gateway } from "./gateway/service.js";
import { SecretStore } from "./secrets/store.js";

// 3.12 in the running app: the Access-gated panel on the tunnel ingress listener, S7 on the main port, the Host and Origin
// lists that follow the published panel, and the terminal rule on the tunnel ingress.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";
const PANEL_HOST = `dev-host.${BASE}`;
const PANEL_ORIGIN = `https://${PANEL_HOST}`;

let dir: string;
let fake: FakeCloudflare;
let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let auth: Auth;
let cloudflare: CloudflareService;
let ingressPort: number;
let aud: string;

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as { port: number }).port;
			server.close(() => resolve(port));
		});
	});

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-panel-"));
	fake = await startFakeCloudflare({
		zones: [BASE],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	const dataKey = randomBytes(32);
	const gateway = new Gateway({
		db,
		clock: () => T0,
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
	await gateway.configure({ names: { base: BASE, sub: "lab" }, token: TOKEN });
	cloudflare = new CloudflareService({
		db,
		secrets: new SecretStore(db, dataKey, () => T0),
		clock: () => T0,
		gateway,
		refreshTunnel: async () => {},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: { byName: () => null, byId: () => null, list: () => [] },
		sleep: async () => {},
		audit: () => {},
		onError: () => {},
	});
	ingressPort = await freePort();
	auth = createAuth(db, { now: () => T0 });
	app = await createApp({
		db,
		auth,
		dataKey,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		services: { gateway, cloudflare },
		git: { ingress: { port: ingressPort } },
		config: {
			port: 8080,
			origins: ["http://127.0.0.1:8080"],
			features: ["home", "gateway", "docker", "terminal"],
			version: "9.9.9",
			cookieSecure: "auto",
		},
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	await app.ready();
	await cloudflare.setToken(TOKEN);
	await cloudflare.accessDefaults({
		teamDomain: fake.team,
		sessionDuration: "24h",
		defaultEmails: ["owner@example.test"],
	});
	await cloudflare.createTunnel("neo-host");
	await cloudflare.panel({
		enabled: true,
		label: "dev-host",
		zone: BASE,
		emails: ["owner@example.test"],
	});
	aud = cloudflare.panelGate()?.aud ?? "";
});
afterEach(async () => {
	await app.close();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

interface Reply {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	// biome-ignore lint/suspicious/noExplicitAny: a test helper over arbitrary JSON
	json(): any;
	body: string;
}
function tunnel(
	method: string,
	path: string,
	headers: Record<string, string>,
	payload?: unknown,
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const body = payload === undefined ? undefined : JSON.stringify(payload);
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port: ingressPort,
				method,
				path,
				headers: {
					"x-neo-listener": "tunnel",
					"x-forwarded-for": "198.51.100.7",
					host: PANEL_HOST,
					...(body ? { "content-type": "application/json" } : {}),
					...headers,
				},
			},
			(res) => {
				let text = "";
				res.on("data", (c) => {
					text += c;
				});
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: text,
						json: () => JSON.parse(text),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}
const jwt = (over: { aud?: string } = {}) => ({
	"cf-access-jwt-assertion": fake.issueJwt({ aud: over.aud ?? aud }),
});

/**
 * A session on the Internet (the tunnel is the Internet to the policy). A password alone never signs in there (sign-in is off by
 * default, and wants 2FA when it is on), so the session is made as a row, with the Internet's sign-in allowed.
 */
function signInThroughTheTunnel() {
	// the preset, with sign-in allowed on the Internet
	const policy = structuredClone(PRESET);
	policy.signin.internet = {
		allowed: true,
		newDevices: "cli",
		idleMinutes: 10,
		maxHours: 12,
		passkeyOnly: false,
	};
	writePolicy(db, policy, "owner", T0);
	const made = sessionOn(db, "internet", T0);
	return { cookie: made.cookie, csrf: made.csrf };
}

describe("the published panel through the tunnel ingress", () => {
	test("without a JWT, with another team's or a stack's JWT the answer is 401 and the app is not reached", async () => {
		const bad = await tunnel("GET", "/healthz", {});
		expect(bad.status).toBe(401);
		expect(bad.body).toContain("Sign in through Cloudflare Access");
		for (const header of [
			jwt({ aud: "z".repeat(64) }),
			{
				"cf-access-jwt-assertion": fake.issueJwt({
					aud,
					iss: "https://other.cloudflareaccess.com",
				}),
			},
		])
			expect((await tunnel("GET", "/healthz", header)).status).toBe(401);
	});

	test("with a fake-issued JWT the panel answers; a password alone does not sign in through the tunnel (sign-in is off on the Internet)", async () => {
		const health = await tunnel("GET", "/healthz", jwt());
		expect(health.status).toBe(200);
		expect(health.json()).toEqual({
			ok: true,
			version: "9.9.9",
			instance: expect.any(String),
		});
		const res = await tunnel(
			"POST",
			"/trpc/auth.login",
			{
				origin: PANEL_ORIGIN,
				cookie: knownDevice(auth, "Test browser", true),
				...jwt(),
			},
			{ password: PASSWORD },
		);
		expect(res.status).toBe(403);
		expect(res.json().error.message).toBe(
			"Signing in from the Internet is switched off.",
		);
		expect(res.headers["set-cookie"]).toBeUndefined();
	});

	test("a mutation from another origin is still refused behind the gate", async () => {
		const res = await tunnel(
			"POST",
			"/trpc/auth.login",
			{ origin: "https://evil.example.test", ...jwt() },
			{ password: PASSWORD },
		);
		expect(res.status).toBe(403);
	});

	test("a terminal session can be created through the tunnel ingress after the gate and the sign-in", async () => {
		const { cookie, csrf } = signInThroughTheTunnel();
		// The tunnel is the Internet to the network policy, where the preset hides the host terminal; this test is about the transport rule.
		openAccess(db);
		const res = await tunnel(
			"POST",
			"/trpc/terminal.sessions.create",
			{ origin: PANEL_ORIGIN, cookie, "x-neo-csrf": csrf, ...jwt() },
			{ target: "host" },
		);
		expect(res.status, res.body).toBe(200);
	});

	test("with the preset, the host terminal is not available through the tunnel even after the gate and the sign-in", async () => {
		const { cookie, csrf } = signInThroughTheTunnel();
		const res = await tunnel(
			"POST",
			"/trpc/terminal.sessions.create",
			{ origin: PANEL_ORIGIN, cookie, "x-neo-csrf": csrf, ...jwt() },
			{ target: "host" },
		);
		expect(res.status).toBe(403);
		expect(res.body).toContain(
			"Host terminal is not available from the Internet.",
		);
	});

	test("the same call without the JWT is refused by the gate, without the cookie by the session", async () => {
		const { cookie, csrf } = signInThroughTheTunnel();
		const noJwt = await tunnel(
			"POST",
			"/trpc/terminal.sessions.create",
			{ origin: PANEL_ORIGIN, cookie, "x-neo-csrf": csrf },
			{ target: "host" },
		);
		expect(noJwt.status).toBe(401);
		const noSession = await tunnel(
			"POST",
			"/trpc/terminal.sessions.create",
			{ origin: PANEL_ORIGIN, "x-neo-csrf": csrf, ...jwt() },
			{ target: "host" },
		);
		expect(noSession.status).not.toBe(200);
	});

	test("unpublishing closes it again: the panel is 404 on the ingress and its origin is gone", async () => {
		await cloudflare.panel({
			enabled: false,
			label: "dev-host",
			zone: BASE,
			emails: ["owner@example.test"],
		});
		expect((await tunnel("GET", "/healthz", jwt())).status).toBe(404);
		const login = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			headers: {
				host: "127.0.0.1:8080",
				origin: PANEL_ORIGIN,
				"content-type": "application/json",
			},
			payload: JSON.stringify({ password: PASSWORD }),
		});
		expect(login.statusCode).toBe(403);
	});
});

describe("the main port (S7 unchanged)", () => {
	test("X-Neo-Listener tunnel is 403 on the main port, with or without a JWT, whatever the Host", async () => {
		for (const host of ["127.0.0.1:8080", PANEL_HOST]) {
			const res = await app.inject({
				url: "/healthz",
				headers: {
					host,
					"x-neo-listener": "tunnel",
					"cf-access-jwt-assertion": fake.issueJwt({ aud }),
				},
			});
			expect(res.statusCode, host).toBe(403);
		}
	});

	test("a terminal call on the main port that claims the tunnel is refused as a tunnel request", async () => {
		const login = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			headers: {
				host: "127.0.0.1:8080",
				origin: "http://127.0.0.1:8080",
				"content-type": "application/json",
				cookie: knownDevice(auth),
			},
			payload: JSON.stringify({ password: PASSWORD }),
		});
		const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
		const csrf = login.json().result.data.csrfToken as string;
		const res = await app.inject({
			method: "POST",
			url: "/trpc/terminal.sessions.create",
			headers: {
				host: "127.0.0.1:8080",
				origin: "http://127.0.0.1:8080",
				cookie,
				"x-neo-csrf": csrf,
				"x-neo-listener": "tunnel",
				"content-type": "application/json",
			},
			payload: JSON.stringify({ target: "host" }),
		});
		expect(res.statusCode).toBe(403);
	});
});

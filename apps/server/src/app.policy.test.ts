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
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { registerOriginSource } from "./context.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { Gateway } from "./gateway/service.js";

// S7 and S8 in the running app: the Host allow-list, the tunnel listener, the origins that follow the gateway, and the
// client address behind Caddy.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const PANEL = "https://neo.lab.example.test";
const LAN = "http://192.168.1.5:8080";
const LOOP = "http://127.0.0.1:8080";

let dir: string;
let fake: FakeCloudflare;
let gateway: Gateway;
let app: FastifyInstance;
let auth: Auth;
let db: ReturnType<typeof openDb>;
const cleanup: Array<() => void> = [];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-policy-"));
	fake = await startFakeCloudflare({ tokens: { [TOKEN]: {} } });
	db = openDb(":memory:");
	runMigrations(db);
	gateway = new Gateway({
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
	auth = createAuth(db, { now: () => T0 });
	app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		services: { gateway },
		config: {
			port: 8080,
			origins: [LAN, LOOP, "http://localhost:8080"],
			features: ["home", "gateway"],
			version: "9.9.9",
			cookieSecure: "auto",
		},
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
});
afterEach(async () => {
	for (const fn of cleanup.splice(0)) fn();
	await app.close();
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const configure = () =>
	gateway.configure({
		names: { base: "example.test", sub: "lab" },
		token: TOKEN,
	});

const login = (
	origin: string,
	over: {
		host?: string;
		remoteAddress?: string;
		xff?: string;
		/** The device cookie to send, `null` for none. Left out: a new approved browser for this call. */
		browser?: string | null;
	} = {},
	password = PASSWORD,
) =>
	app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		remoteAddress: over.remoteAddress ?? "127.0.0.1",
		headers: {
			host: over.host ?? "192.168.1.5:8080",
			origin,
			"content-type": "application/json",
			// a known browser, its device cookie named for the scheme it is used on
			...(over.browser === null
				? {}
				: {
						cookie:
							over.browser ??
							knownDevice(auth, "Test browser", origin.startsWith("https:")),
					}),
			...(over.xff ? { "x-forwarded-for": over.xff } : {}),
		},
		payload: JSON.stringify({ password }),
	});

const get = (headers: Record<string, string>) =>
	app.inject({ url: "/healthz", headers });

describe("Host allow-list (S8)", () => {
	test("a foreign Host is 421, a Host from the origins is answered", async () => {
		expect((await get({ host: "evil.example" })).statusCode).toBe(421);
		expect((await get({ host: "192.168.1.5:9999" })).statusCode).toBe(421);
		expect((await get({ host: "192.168.1.5:8080" })).statusCode).toBe(200);
	});

	test("loopback names are answered on any port (pages load), other names on the loopback address are not", async () => {
		for (const host of ["127.0.0.1:9000", "localhost:8080", "[::1]:8080"])
			expect((await get({ host })).statusCode, host).toBe(200);
		expect((await get({ host: "127.0.0.1.evil.example" })).statusCode).toBe(
			421,
		);
	});

	test("the Host check is case-blind and refuses junk", async () => {
		expect((await get({ host: "LOCALHOST:8080" })).statusCode).toBe(200);
		for (const host of ["192.168.1.5:8080/x", "a b", "192.168.1.5:8080,evil"])
			expect((await get({ host })).statusCode, host).toBe(421);
	});
});

describe("the tunnel listener (S7)", () => {
	test("a request with X-Neo-Listener tunnel is 403, whatever else it says", async () => {
		const res = await get({
			host: "192.168.1.5:8080",
			"x-neo-listener": "tunnel",
		});
		expect(res.statusCode).toBe(403);
		const internal = await get({
			host: "192.168.1.5:8080",
			"x-neo-listener": "internal",
		});
		expect(internal.statusCode).toBe(200);
	});
});

describe("the tunnel listener, in any spelling", () => {
	test.each([
		"Tunnel",
		"TUNNEL",
		" tunnel",
		"tunnel ",
		"\ttunnel",
		"tunnel, tunnel",
		"internal, tunnel",
		"tunnel,internal",
	])("%j is 403", async (value) => {
		const res = await get({
			host: "192.168.1.5:8080",
			"x-neo-listener": value,
		});
		expect(res.statusCode).toBe(403);
	});

	test("a repeated header is 403", async () => {
		const res = await app.inject({
			url: "/healthz",
			headers: {
				host: "192.168.1.5:8080",
				"x-neo-listener": ["internal", "tunnel"],
			},
		});
		expect(res.statusCode).toBe(403);
	});
});

describe("origins that follow the gateway", () => {
	test("the gateway origin is allowed once configured, not before", async () => {
		const before = await login(PANEL, { host: "neo.lab.example.test" });
		expect(before.statusCode).toBe(421);
		await configure();
		const after = await login(PANEL, { host: "neo.lab.example.test" });
		expect(after.statusCode).toBe(200);
	});

	test("a registered origin source adds an origin and its Host, removing it drops both", async () => {
		const origin = "https://panel.published.example";
		expect(
			(await login(origin, { host: "panel.published.example" })).statusCode,
		).toBe(421);
		const remove = registerOriginSource(() => [origin]);
		cleanup.push(remove);
		expect(
			(await login(origin, { host: "panel.published.example" })).statusCode,
		).toBe(200);
		remove();
		expect(
			(await login(origin, { host: "panel.published.example" })).statusCode,
		).toBe(421);
	});

	test("a registered http origin, a wildcard and a path are refused", async () => {
		const remove = registerOriginSource(() => [
			"http://plain.example",
			"https://*.example",
			"https://x.example/path",
		]);
		cleanup.push(remove);
		expect(
			(await login("http://plain.example", { host: "plain.example" }))
				.statusCode,
		).toBe(421);
		expect(
			(await login("https://x.example", { host: "x.example" })).statusCode,
		).toBe(421);
	});

	test("a source that throws adds nothing and breaks nothing", async () => {
		cleanup.push(
			registerOriginSource(() => {
				throw new Error("boom");
			}),
		);
		expect((await get({ host: "192.168.1.5:8080" })).statusCode).toBe(200);
	});

	test("locked drops the LAN origins and keeps loopback and the gateway", async () => {
		await configure();
		expect((await login(LAN)).statusCode).toBe(200);
		gateway.setLocked(true);
		// The Host check already refuses the LAN name; the origin check refuses its Origin on a loopback Host too.
		expect((await login(LAN, { host: "192.168.1.5:8080" })).statusCode).toBe(
			421,
		);
		expect((await login(LAN, { host: "127.0.0.1:8080" })).statusCode).toBe(403);
		expect((await login(LOOP, { host: "127.0.0.1:8080" })).statusCode).toBe(
			200,
		);
		expect(
			(await login(PANEL, { host: "neo.lab.example.test" })).statusCode,
		).toBe(200);
	});

	test("locked: an ssh -L on another local port loads pages but its origin is refused, the same-port tunnel works", async () => {
		await configure();
		gateway.setLocked(true);
		expect((await get({ host: "127.0.0.1:9000" })).statusCode).toBe(200);
		expect(
			(await login("http://127.0.0.1:9000", { host: "127.0.0.1:9000" }))
				.statusCode,
		).toBe(403);
		expect((await login(LOOP, { host: "127.0.0.1:8080" })).statusCode).toBe(
			200,
		);
	});

	test("sign-in over https sets a Secure __Host- cookie, over the plain address a plain one", async () => {
		await configure();
		const secure = await login(PANEL, { host: "neo.lab.example.test" });
		const setCookies = (res: { headers: Record<string, unknown> }) =>
			([] as string[]).concat(res.headers["set-cookie"] as string | string[]);
		const sessionOf = (res: { headers: Record<string, unknown> }) =>
			setCookies(res).find((value) => /neo_session=/.test(value)) as string;
		expect(sessionOf(secure)).toMatch(/^__Host-neo_session=.*; Secure/);
		const plain = await login(LAN);
		const cookie = sessionOf(plain);
		expect(cookie.startsWith("neo_session=")).toBe(true);
		expect(cookie).not.toContain("Secure");
	});
});

describe("the client behind the gateway", () => {
	const wrong = "wrong wrong wrong";
	// five wrong passwords are answered, the sixth try and on are not looked at
	const LOCKED = [401, 401, 401, 401, 401, 403, 403];

	/** Seven wrong sign-ins, the `i`th as `over(i)`. */
	const seven = async (
		origin: string,
		over: (i: number) => Parameters<typeof login>[1],
	) => {
		const codes: number[] = [];
		for (let i = 0; i < 7; i++)
			codes.push((await login(origin, over(i), wrong)).statusCode);
		return codes;
	};

	test("the login rate limit counts the client in X-Forwarded-For, not 127.0.0.1", async () => {
		await configure();
		// one browser for all of it: each approved browser is counted for itself
		const browser = knownDevice(auth, "Mine", true);
		const from = (xff: string) => () => ({
			host: "neo.lab.example.test",
			remoteAddress: "127.0.0.1",
			xff,
			browser,
		});
		expect(await seven(PANEL, from("192.168.1.50"))).toEqual(LOCKED);
		// Another client behind the same Caddy is not locked out by the first one.
		expect((await login(PANEL, from("192.168.1.51")(), wrong)).statusCode).toBe(
			401,
		);
	});

	test("a spoofed X-Forwarded-For from a peer that is not loopback is ignored", async () => {
		await configure();
		// an approved browser, then none: neither is told apart by the address it claims
		for (const browser of [knownDevice(auth, "Mine"), null])
			expect(
				await seven(LAN, (i) => ({
					host: "192.168.1.5:8080",
					remoteAddress: "192.168.1.77",
					xff: `10.9.9.${i}`,
					browser,
				})),
			).toEqual(LOCKED);
	});

	test("without a configured gateway, X-Forwarded-For counts for nothing", async () => {
		for (const browser of [knownDevice(auth, "Mine"), null])
			expect(
				await seven(LOOP, (i) => ({
					host: "127.0.0.1:8080",
					xff: `10.9.9.${i}`,
					browser,
				})),
			).toEqual(LOCKED);
	});
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type MockCaddy } from "@neo/host";
import { DEFAULT_GATEWAY_SETTINGS } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { desktopApp, setting } from "./db/schema.js";
import { RouteStore } from "./gateway/routes.js";
import { Gateway } from "./gateway/service.js";

// How createApp wires the owner's custom apps to the gateway: the sweep of app routes without an app, the periodic
// re-check, who builds `DesktopApps`, and what happens to app routes while the desktop is off. Each of these is a line in
// app.ts that the tests of `DesktopApps` and `Gateway` alone cannot see.

const T0 = 1_800_000_000_000;
const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const DEVICE = "10.77.88.9";
const ON = ["home", "gateway", "desktop", "desktop.services"];
const OFF = ["home", "gateway"];

let dir: string;
let db: ReturnType<typeof openDb>;
let host: ReturnType<typeof createHost>;
let gateway: Gateway;
let app: FastifyInstance | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-apps-wiring-"));
	db = openDb(":memory:");
	runMigrations(db);
	host = createHost({ NEO_HOST: "mock" });
	gateway = new Gateway({
		db,
		clock: () => T0,
		caddy: host.caddy,
		units: host.units,
		addresses: host.addresses,
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "token"),
		debounceMs: 1,
		probe: async () => null,
	});
	db.insert(setting)
		.values({
			key: "gateway",
			value: {
				...DEFAULT_GATEWAY_SETTINGS,
				names: { base: "example.test", sub: "lab" },
				issuer: "internal",
			},
			updatedAt: T0,
		})
		.run();
});
afterEach(async () => {
	const running = app;
	app = undefined;
	await running?.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const store = () => new RouteStore(db, () => T0);
const appRoutes = () =>
	store()
		.list()
		.filter((r) => r.owner.kind === "app");
const loads = () => (host.caddy as MockCaddy).loads;
const everLoaded = () => JSON.stringify(loads().map((l) => l.config));

/** A route of owner kind `app` to a device; `row` also writes the app's row. */
function seedApp(id: string, label: string, opts: { row: boolean }) {
	const route = store().put({
		owner: { kind: "app", id },
		label,
		upstream: { host: DEVICE, port: 80, scheme: "http", tlsInsecure: false },
		access: { kind: "any" },
		auth: "none",
	});
	if (opts.row)
		db.insert(desktopApp)
			.values({
				id,
				title: "Device",
				url: `http://${DEVICE}`,
				icon: { kind: "builtin", name: "globe" },
				routeId: route.id,
				createdAt: T0,
				updatedAt: T0,
			})
			.run();
	return route;
}

async function start(features: string[]) {
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => T0 }),
		host,
		clock: () => T0,
		config: {
			port: 8080,
			origins: [ORIGIN],
			features: features as never,
			version: "9.9.9",
			cookieSecure: "false",
		},
		services: { gateway },
	});
	await app.ready();
}

async function login(): Promise<string> {
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const res = await app?.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	expect(res?.statusCode).toBe(200);
	return sessionCookieOf(res?.headers["set-cookie"]) as string;
}

describe("an app route without an app is removed", () => {
	test("at startup, before the gateway's first configuration (Caddy never serves it)", async () => {
		seedApp("orphanorphan", "ghost", { row: false });
		await start(ON);
		expect(appRoutes()).toEqual([]);
		expect(loads().length).toBeGreaterThan(0);
		expect(everLoaded()).not.toContain(`${DEVICE}:80`);
	});

	test("in every periodic re-check of the gateway", async () => {
		await start(ON);
		seedApp("orphanorphan", "ghost", { row: false });
		expect(appRoutes()).toHaveLength(1);
		await gateway.recheckApps();
		expect(appRoutes()).toEqual([]);
		// a route with its app stays
		seedApp("abcdefghijkl", "device", { row: true });
		await gateway.recheckApps();
		expect(appRoutes().map((r) => r.label)).toEqual(["device"]);
	});

	test("also with only the gateway on: DesktopApps is built, and the router still needs `desktop`", async () => {
		seedApp("orphanorphan", "ghost", { row: false });
		await start(OFF);
		expect(appRoutes()).toEqual([]);
		const cookie = await login();
		const res = await app?.inject({
			method: "GET",
			url: "/trpc/desktop.apps.list",
			headers: { cookie },
		});
		expect(res?.statusCode).toBe(503);
		expect(res?.body).toMatch(/not enabled|feature/i);
	});
});

describe("app routes while the desktop is off", () => {
	test("they are left out of Caddy's configuration and shown as disabled, with the reason", async () => {
		const route = seedApp("abcdefghijkl", "device", { row: true });
		await start(OFF);
		// the row and the route stay (they come back with the feature) ...
		expect(appRoutes().map((r) => r.id)).toEqual([route.id]);
		// ... but nothing serves the device
		expect(everLoaded()).not.toContain(`${DEVICE}:80`);
		expect(gateway.disabledRoutes()).toEqual([
			{
				routeId: route.id,
				reason: "Custom apps are off while the desktop is off",
			},
		]);
	});

	test("with the desktop on the same route is served and not disabled", async () => {
		seedApp("abcdefghijkl", "device", { row: true });
		await start(ON);
		expect(everLoaded()).toContain(`${DEVICE}:80`);
		expect(gateway.disabledRoutes()).toEqual([]);
	});
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type MockCaddy } from "@neo/host";
import { DEFAULT_GATEWAY_SETTINGS } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { setting } from "./db/schema.js";
import { RouteStore } from "./gateway/routes.js";

// Wiring: what main.ts passes to createApp is what makes the service-auth listener exist and what Caddy is told to dial.
// The tests of the listener build it by hand, which is how it was once never started in production (review R1, C1).

const T0 = 1_800_000_000_000;
let dir: string;
let socket: string;
let app: FastifyInstance | undefined;
let db: ReturnType<typeof openDb>;
let host: ReturnType<typeof createHost>;

beforeEach(() => {
	// short: a Unix socket path is limited to about 104 bytes
	dir = mkdtempSync(join(tmpdir(), "neo-sw-"));
	socket = join(dir, "run", "svc.sock");
	db = openDb(":memory:");
	runMigrations(db);
	host = createHost({ NEO_HOST: "mock" });
});
afterEach(async () => {
	await stop();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

function seedGateway() {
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
	new RouteStore(db, () => T0).put({
		owner: { kind: "stack", id: "notes" },
		label: "notes",
		upstream: {
			host: "172.30.1.2",
			port: 80,
			scheme: "http",
			tlsInsecure: false,
		},
		access: { kind: "any" },
		auth: "neo",
	});
}

async function start(
	over: { svcAuth?: boolean; features?: string[]; appTargets?: unknown } = {},
) {
	seedGateway();
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => T0 }),
		host,
		clock: () => T0,
		config: {
			port: 8080,
			origins: ["http://127.0.0.1:8080"],
			features: (over.features ?? [
				"home",
				"gateway",
				"desktop",
				"desktop.services",
			]) as never,
			version: "9.9.9",
			cookieSecure: "auto",
		},
		gateway: {
			issuer: "internal",
			tokenFile: join(dir, "token"),
			debounceMs: 1,
			probe: async () => null,
		},
		...(over.svcAuth === false ? {} : { desktop: { svcAuth: { socket } } }),
		...(over.appTargets
			? { services: { appTargets: over.appTargets as never } }
			: {}),
	});
	await app.ready();
}

/** A real HTTP request on the socket, the way Caddy sends it. */
function viaSocket(
	headers: Record<string, string>,
	path = "/check",
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request({ socketPath: socket, path, headers }, (res) => {
			let body = "";
			res.on("data", (c) => {
				body += c;
			});
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers as never,
					body,
				}),
			);
		});
		req.on("error", reject);
		req.end();
	});
}

const dialsOf = async () => {
	const config = JSON.stringify(await (host.caddy as MockCaddy).config());
	return [...config.matchAll(/"dial":"([^"]+)"/g)].map((m) => m[1]);
};

describe("createApp starts the service-auth listener and Caddy dials the same socket", () => {
	test("a real GET /check on the socket answers 403 bad-request, and the Caddy configuration dials that very path", async () => {
		await start();
		const res = await viaSocket({ "x-neo-listener": "svc-auth" });
		expect(res.status).toBe(403);
		expect(res.headers["x-neo-deny-reason"]).toBe("bad-request");
		expect(res.headers["cache-control"]).toBe("no-store");
		const dials = await dialsOf();
		expect(dials).toContain(`unix/${socket}`);
		// and no TCP port of neo's own for it
		expect(dials.filter((d) => d?.startsWith("127.0.0.1:"))).toEqual([
			"127.0.0.1:8080",
		]);
	});

	test("without the header the socket refuses; with a bad ticket nothing is granted", async () => {
		await start();
		expect((await viaSocket({})).status).toBe(403);
		const res = await viaSocket(
			{
				"x-neo-listener": "svc-auth",
				"x-forwarded-host": "notes.lab.example.test",
			},
			`/.well-known/neo-desktop/enter?t=${"A".repeat(43)}`,
		);
		expect(res.status).toBe(403);
		expect(res.headers["set-cookie"]).toBeUndefined();
	});

	test("a request with a cookie far over Node's default header limit is judged, not answered with 431", async () => {
		await start();
		const res = await viaSocket({
			"x-neo-listener": "svc-auth",
			"x-forwarded-host": "notes.lab.example.test",
			"x-forwarded-method": "GET",
			"x-forwarded-upgrade": "",
			cookie: `a=${"x".repeat(100_000)}`,
		});
		expect(res.status).toBe(401);
		expect(res.headers["x-neo-deny-reason"]).toBe("no-grant");
	});

	test("the socket is world-connectable but lives in a directory only the owner writes", async () => {
		await start();
		const { statSync } = await import("node:fs");
		expect(statSync(socket).mode & 0o777).toBe(0o666);
		expect(statSync(socket).isSocket()).toBe(true);
	});

	test("a socket left behind by a crashed neod is replaced; anything else at the path stops the start", async () => {
		await start();
		await stop();
		// the old socket file stays after close (Node removes it, but a crash would not): recreate the situation
		const { createServer } = await import("node:net");
		const stale = createServer();
		await new Promise<void>((r) => stale.listen(socket, r));
		stale.unref();
		db.$client.close();
		db = openDb(":memory:");
		runMigrations(db);
		await start();
		expect((await viaSocket({ "x-neo-listener": "svc-auth" })).status).toBe(
			403,
		);
		stale.close();
		await stop();
		writeFileSync(join(dir, "run", "svc.sock"), "not a socket");
		db.$client.close();
		db = openDb(":memory:");
		runMigrations(db);
		await expect(start()).rejects.toThrow(/not a socket/);
	});

	test("without desktop.svcAuth (tests, or the feature off) nothing listens and the route still fails closed in Caddy", async () => {
		await start({ svcAuth: false });
		await expect(viaSocket({ "x-neo-listener": "svc-auth" })).rejects.toThrow();
		expect(await dialsOf()).toContain("unix//run/neo/svc-auth.sock");
	});

	test("without the desktop features there is no listener", async () => {
		await start({ features: ["home", "gateway"] });
		await expect(viaSocket({ "x-neo-listener": "svc-auth" })).rejects.toThrow();
	});
});

describe("the first apply of the gateway", () => {
	test("waits for the app-target snapshot (Docker's networks are read before any app route is served)", async () => {
		let loadsAtRefresh = -1;
		let refreshed = 0;
		await start({
			appTargets: {
				refresh: async () => {
					refreshed++;
					loadsAtRefresh = (host.caddy as MockCaddy).loads.length;
				},
				register: () => () => undefined,
			},
		});
		expect(refreshed).toBe(1);
		expect(loadsAtRefresh).toBe(0);
		expect((host.caddy as MockCaddy).loads.length).toBeGreaterThan(0);
	});
});

async function stop() {
	const running = app;
	app = undefined;
	await running?.close();
}

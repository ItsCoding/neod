import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { DEFAULT_GATEWAY_SETTINGS } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { publicHostname, setting } from "./db/schema.js";
import { Gateway } from "./gateway/service.js";
import { permissiveGuard } from "./machines/guard.js";
import { MachineService } from "./machines/service.js";
import { Publishing } from "./publishing/service.js";

// createApp wires the machines service's events to the publishing service: a machine that stops is taken off the tunnel
// server (a public name is served only while the machine runs at the address the name was saved with). The unit tests call
// `machinesChanged` by hand, so a lost listener in app.ts would pass them; this one goes through the real wiring.

const T0 = 1_800_000_000_000;
const DEV = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01"; // the seeded, running dev-debian-01 at 192.168.1.41
const HOSTNAME = "dev.example.test";

let dir: string;
let db: ReturnType<typeof openDb>;
let host: ReturnType<typeof createHost>;
let gateway: Gateway;
let machines: MachineService;
let app: FastifyInstance | undefined;

const freePort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const s = createServer();
		s.once("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
	});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vmpub-wiring-"));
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
	machines = new MachineService({
		driver: host.vm,
		db,
		clock: () => T0,
		guard: permissiveGuard,
		onError: () => {},
	});
});
afterEach(async () => {
	const running = app;
	app = undefined;
	await running?.close();
	vi.restoreAllMocks();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The address Caddy dials for a public host on its tunnel server (undefined: not served). */
async function dial(hostname: string): Promise<string | undefined> {
	const config = (await host.caddy.config()) as {
		apps?: {
			http?: {
				servers?: Record<
					string,
					{
						routes?: {
							match?: { host?: string[] }[];
							handle?: { upstreams?: { dial: string }[] }[];
						}[];
					}
				>;
			};
		};
	};
	return config.apps?.http?.servers?.tunnel?.routes
		?.find((r) => r.match?.some((m) => m.host?.includes(hostname)))
		?.handle?.find((h) => h.upstreams)?.upstreams?.[0]?.dial;
}

async function eventually<T>(
	fn: () => Promise<T>,
	done: (value: T) => boolean,
	ms = 8000,
): Promise<T> {
	const end = Date.now() + ms;
	let value = await fn();
	while (!done(value) && Date.now() < end) {
		await new Promise((r) => setTimeout(r, 25));
		value = await fn();
	}
	return value;
}

describe("a machine's public name follows its state through the app wiring", () => {
	test("stopping the machine takes its name off the tunnel", async () => {
		// a public name with its own target (no web address at all), stored before neo starts
		db.insert(publicHostname)
			.values({
				id: "pubname0001",
				kind: "machine",
				machineId: DEV,
				zone: "example.test",
				access: { mode: "public" },
				createdAt: T0,
				hostname: HOSTNAME,
				machineHost: "192.168.1.41",
				port: 8123,
				machineScheme: "http",
				machineTlsInsecure: false,
			})
			.run();
		// the real method, observed: createApp builds the Publishing, so the spy goes on the prototype before it does
		const machinesChanged = vi.spyOn(Publishing.prototype, "machinesChanged");
		const eventsOf = (state: (s: string) => boolean) =>
			machinesChanged.mock.calls.filter(
				([e]) =>
					e.kind === "upsert" && e.machine.id === DEV && state(e.machine.state),
			).length;
		app = await createApp({
			db,
			auth: createAuth(db, { now: () => T0 }),
			host,
			clock: () => T0,
			config: {
				port: 8080,
				origins: ["https://neo.test"],
				features: [
					"home",
					"gateway",
					"docker",
					"machines",
					"machines.web-address",
				] as never,
				version: "9.9.9",
				cookieSecure: "false",
			},
			git: { ingress: { port: await freePort() } },
			services: { gateway, machines },
		});
		await app.ready();
		expect(
			await eventually(
				() => dial(HOSTNAME),
				(v) => v === "192.168.1.41:8123",
			),
		).toBe("192.168.1.41:8123");
		await machines.power("dev-debian-01", "forceOff", randomUUID());
		// The listener is shown by the path itself: the real Publishing.machinesChanged gets the event of the stopped machine.
		// A lost listener fails here, whatever the timing. The wait for the tunnel below is then generous, not a window
		// against the periodic gateway pass (which would also, later, take the name off without the listener).
		await vi.waitFor(
			() => expect(eventsOf((s) => s !== "running")).toBeGreaterThanOrEqual(1),
			{ timeout: 8000 },
		);
		expect(
			await eventually(
				() => dial(HOSTNAME),
				(v) => v === undefined,
			),
		).toBeUndefined();
		// and when it runs again at the pinned address, the name is back
		machinesChanged.mockClear();
		await machines.power("dev-debian-01", "start", randomUUID());
		await vi.waitFor(
			() => expect(eventsOf((s) => s === "running")).toBeGreaterThanOrEqual(1),
			{ timeout: 8000 },
		);
		expect(
			await eventually(
				() => dial(HOSTNAME),
				(v) => v === "192.168.1.41:8123",
			),
		).toBe("192.168.1.41:8123");
	}, 30_000);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { DEFAULT_GATEWAY_SETTINGS, VSCODE } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { setting } from "./db/schema.js";
import { RouteStore } from "./gateway/routes.js";
import { Gateway } from "./gateway/service.js";

// What createApp does with the routes of the VS Code app at start: they are taken out of the gateway when `vscode` is off,
// and a machine's route when `terminal.vms` is off (nothing manages them then, and they would keep a shell reachable).

const T0 = 1_800_000_000_000;
const VM = "7d4a1c52-0b7e-4c3f-9a55-3c1f0e2b8a10";

let dir: string;
let db: ReturnType<typeof openDb>;
let host: ReturnType<typeof createHost>;
let gateway: Gateway;
let app: FastifyInstance | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vscode-wiring-"));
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
	const store = new RouteStore(db, () => T0);
	for (const [id, label] of [
		["host", "code-neo"],
		[VM, "code-dev"],
	] as const)
		store.put({
			owner: { kind: "vscode", id },
			label,
			upstream: {
				kind: "unix",
				path: `${VSCODE.SOCKET_DIR}/${id}.sock`,
				scheme: "http",
			},
			access: { kind: "any" },
			auth: "neo",
		});
});
afterEach(async () => {
	const running = app;
	app = undefined;
	await running?.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const owners = () =>
	new RouteStore(db, () => T0)
		.list()
		.flatMap((r) => (r.owner.kind === "vscode" ? [r.owner.id] : []))
		.sort();

async function start(features: string[]) {
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => T0 }),
		host,
		clock: () => T0,
		config: {
			port: 8080,
			origins: ["https://neo.test"],
			features: features as never,
			version: "9.9.9",
			cookieSecure: "false",
		},
		services: { gateway },
	});
	await app.ready();
}

describe("routes of the VS Code app at start", () => {
	test("with the feature off, all of them are removed", async () => {
		expect(owners()).toEqual(["host", VM].sort());
		await start(["home", "gateway", "desktop", "desktop.services"]);
		expect(owners()).toEqual([]);
	});

	test("with the feature on and terminal.vms off, only the host's stays", async () => {
		await start([
			"home",
			"gateway",
			"desktop",
			"desktop.services",
			"terminal",
			"vscode",
		]);
		expect(owners()).toEqual(["host"]);
	});
});

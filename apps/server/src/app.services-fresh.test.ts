import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	type AttentionItem,
	OPS_SERVICES,
	type OpsFacts,
	type OpsServiceView,
	type OpsUnitFact,
	opsServicesOf,
} from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { sessionOn } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { owner } from "./db/schema.js";

// A server right after the installer: which units it enables and which of them really run is read from its stages and units, and with
// nothing set up no service of it may be called a fault.

const install = join(import.meta.dirname, "../../../install");
const stages = readdirSync(join(install, "stages"))
	.filter((name) => name.endsWith(".sh"))
	.map((name) => readFileSync(join(install, "stages", name), "utf8"))
	.join("\n");
const PANEL_UNITS = opsServicesOf("panel").flatMap((row) => [...row.units]);

/** Comes from the package of Docker or of libvirt, which enables and starts it. */
const PACKAGED = ["docker.socket", "libvirtd.socket"];
const enabledByInstaller = (unit: string) =>
	stages
		.split("\n")
		.some(
			(line) =>
				/^\s*systemctl enable\b/.test(line) && line.split(/\s+/).includes(unit),
		);
/** It does not start before a file is there that only neod writes, once the owner sets its feature up. */
const waitsForSetup = (unit: string) => {
	const file = join(install, "units", unit);
	return (
		existsSync(file) &&
		/^ConditionPathExists=/m.test(readFileSync(file, "utf8"))
	);
};

test("what the installer enables, and what of it waits for the owner", () => {
	// started by its socket, and named here only for its state
	for (const unit of PANEL_UNITS)
		if (unit !== "neo-helper.service" && !PACKAGED.includes(unit))
			expect(enabledByInstaller(unit), unit).toBe(true);
	expect(PANEL_UNITS.filter(waitsForSetup).sort()).toEqual([
		"neo-cloudflared.service",
		"neo-dns-lan.service",
		"neo-dns-ts.service",
	]);
});

describe("Settings > Power & services on a new server", () => {
	const T0 = 1_798_522_320_000;
	const RESTS = {
		active: "inactive",
		sub: "dead",
		activeSince: null,
		memoryBytes: null,
	} as const;

	let now: number;
	let dir: string;
	let db: ReturnType<typeof openDb>;
	let app: FastifyInstance;
	let cookie: string;
	let units: Record<string, Partial<OpsUnitFact>>;

	beforeEach(async () => {
		now = T0;
		dir = mkdtempSync(join(tmpdir(), "neo-fresh-"));
		db = openDb(":memory:");
		runMigrations(db);
		db.insert(owner)
			.values({ id: "owner", passwordHash: "x", createdAt: T0 })
			.run();
		units = Object.fromEntries(
			PANEL_UNITS.filter(waitsForSetup).map((unit) => [unit, RESTS]),
		);
		// a computer without a power button: its service ends at once
		units["neo-power.service"] = RESTS;
		// idle for two minutes, and a root helper that nobody asked anything
		units["libvirtd.service"] = RESTS;
		units["neo-helper.service"] = { ...RESTS, enabled: "static" };
		const host = createHost({ NEO_HOST: "mock" });
		const healthy = host.opsFacts;
		host.opsFacts = async () => {
			const facts = (await healthy?.()) as OpsFacts;
			return {
				...facts,
				units: (facts.units ?? []).map((fact) => ({
					...fact,
					...units[fact.unit],
				})),
			};
		};
		app = await createApp({
			db,
			auth: createAuth(db, { now: () => now }),
			host,
			clock: () => now,
			dataKey: randomBytes(32),
			config: {
				port: 8080,
				origins: ["http://127.0.0.1:8080"],
				features: [
					"home",
					"machines",
					"docker",
					"gateway",
					"app-login",
					"memory",
				] as never,
				version: "9.9.9",
				cookieSecure: "auto",
			},
			gateway: {
				issuer: "internal",
				tokenFile: join(dir, "token"),
				debounceMs: 1,
				probe: async () => null,
			},
			dns: { dir: join(dir, "dns") },
			memory: { dir: join(dir, "memory") },
			cloudflare: { tunnel: { tokenFile: join(dir, "tunnel.token") } },
		});
		await app.ready();
		cookie = sessionOn(db, "lan", T0).cookie;
	});
	afterEach(async () => {
		await app.close();
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const get = async <T>(path: string, input?: object): Promise<T> => {
		const query = input
			? `?input=${encodeURIComponent(JSON.stringify(input))}`
			: "";
		const res = await app.inject({
			method: "GET",
			url: `/trpc/${path}${query}`,
			headers: { cookie },
			remoteAddress: "192.168.1.50",
		});
		expect(res.statusCode, res.body).toBe(200);
		return res.json().result.data;
	};
	const states = async () => {
		// an answer that is seconds old is given again
		now += 5000;
		const { services } = await get<{ services: OpsServiceView[] }>(
			"ops.services.list",
			{ box: "local" },
		);
		return Object.fromEntries(services.map((s) => [s.id, s.state]));
	};
	/** What Home says of services once they were seen like this for a while. */
	const faults = async () => {
		await states();
		now += 60_000;
		await states();
		return (await get<AttentionItem[]>("attention.list"))
			.map((item) => item.id)
			.filter((id) => id.startsWith("service-"));
	};

	test("with everything optional off nothing is a fault, on the page or on Home", async () => {
		const said = await states();
		expect(Object.keys(said).sort()).toEqual(
			OPS_SERVICES.filter((row) => row.id !== "link")
				.map((row) => row.id)
				.sort(),
		);
		expect(
			Object.entries(said).filter(([, state]) => state !== "healthy"),
		).toEqual([
			["dns-lan", "off"],
			["dns-ts", "off"],
			["cloudflared", "off"],
		]);
		expect(await faults()).toEqual([]);
	});

	test("a service that failed, or that should run and does not, still is one", async () => {
		units["neo-memory.socket"] = { active: "failed", result: "exit-code" };
		units["neo-caddy.service"] = RESTS;
		expect((await faults()).sort()).toEqual([
			"service-down:caddy",
			"service-down:memory",
		]);
	});

	test("nobody can say whether Tailscale was stopped on purpose: unknown, and no alarm", async () => {
		units["tailscaled.service"] = RESTS;
		expect((await states()).tailscaled).toBe("unknown");
		expect(await faults()).toEqual([]);
		units["tailscaled.service"] = { active: "failed", result: "exit-code" };
		expect(await faults()).toEqual(["service-down:tailscaled"]);
	});
});

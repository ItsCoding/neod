import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockNetflows, E2E_FLOWS } from "@neo/host";
import { FlowQueryInput } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { GEOIP_DIR } from "./geoip.js";
import { createNetflows, netflowsOverrides } from "./wiring.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

async function until(check: () => boolean, ms = 8000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 25));
	}
}

describe("test overrides", () => {
	test("a real host never takes a shorter learning period or another GeoIP folder; the mock host does (M2)", () => {
		const given = { geoipDir: "/tmp/x", learningMs: 0 };
		expect(netflowsOverrides(false, given)).toEqual({
			geoipDir: GEOIP_DIR,
			learningMs: undefined,
		});
		expect(netflowsOverrides(true, { learningMs: 10_000 })).toEqual({
			geoipDir: GEOIP_DIR,
			learningMs: 10_000,
		});
		expect(netflowsOverrides(true, given)).toEqual({
			geoipDir: "/tmp/x",
			learningMs: undefined,
		});
		expect(netflowsOverrides(true, { learningMs: -5 }).learningMs).toBe(
			undefined,
		);
	});
});

describe("the mock host", () => {
	test("the scripted source runs through the real child, the attribution and the store", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-nf-wiring-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const db = openDb(":memory:");
		runMigrations(db);
		cleanup.push(() => db.$client.close());
		const errors: unknown[] = [];
		const host = {
			...createHost({ NEO_HOST: "mock" }),
			netflows: createMockNetflows({ tickMs: 20 }),
		};
		const w = createNetflows({
			db,
			host,
			docker: true,
			machines: true,
			tunnelPort: 8444,
			geoipDir: dir,
			childTuning: { windowMs: 100 },
			onError: (e) => errors.push(e),
		});
		cleanup.push(() => w.stop());

		// the mock host has no kernel to ask: nothing is missing
		expect(w.service.status().prereq).toEqual({
			brNetfilter: true,
			acct: true,
			timestamp: true,
			packages: true,
			units: true,
		});
		await w.service.enable();
		const query = () => w.service.query(FlowQueryInput.parse({ range: "1h" }));
		await until(() => query().rows.length > 0);
		const row = query().rows.find((r) => r.peerIp === "140.82.121.4");
		expect(row).toMatchObject({
			owner: "stack:immich",
			direction: "out",
			port: 443,
			scope: "internet",
		});
		// the names come from the DNS answers of the scripted capture
		await until(() =>
			query().rows.some((r) => r.peerName === "api.github.com"),
		);
		await until(() => w.service.status().sources.ct === "connected");
		expect(w.service.status().sources).toEqual({
			ct: "connected",
			ctdump: expect.any(String),
			pcap: "connected",
		});
		w.service.disable();
		expect(w.service.status().sources.ct).toBe("off");
		expect(errors).toEqual([]);
	}, 20_000);
});

describe("the scenario of the e2e specs", () => {
	test("it is attributed to several owners, with an inbound LAN flow, a tunnel hop and a late destination", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		cleanup.push(() => db.$client.close());
		const errors: unknown[] = [];
		const host = {
			...createHost({ NEO_HOST: "mock" }),
			netflows: createMockNetflows({ ...E2E_FLOWS, tickMs: 20 }),
		};
		const w = createNetflows({
			db,
			host,
			docker: true,
			machines: true,
			tunnelPort: 8444,
			geoipDir: join(tmpdir(), "neo-no-geoip-here"),
			childTuning: { windowMs: 100 },
			onError: (e) => errors.push(e),
		});
		cleanup.push(() => w.stop());
		await w.service.enable();
		const query = () => w.service.query(FlowQueryInput.parse({ range: "1h" }));
		await until(() =>
			query().rows.some((r) => r.peerName === "telemetry.example.io"),
		);
		const rows = query().rows;
		const pair = (name: string) =>
			rows.find((r) => r.peerName === name || r.peerIp === name);
		expect(pair("api.github.com")?.owner).toBe("stack:vaultwarden");
		expect(pair("metadata.example.nl")?.owner).toBe("stack:jellyfin");
		expect(pair("updates.example.co.uk")?.owner).toBe("stack:nextcloud");
		expect(pair("deb.example.de")?.ownerKind).toBe("vm");
		expect(pair("192.168.1.60")).toMatchObject({
			owner: "stack:jellyfin",
			direction: "in",
			scope: "lan",
		});
		expect(rows.some((r) => r.scope === "tunnel")).toBe(true);
		expect(rows.some((r) => r.owner === "unit:caddy")).toBe(true);
		expect(errors).toEqual([]);
	}, 20_000);
});

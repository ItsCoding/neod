import { NeoError } from "@neo/shared";
import { beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import type { DnsService } from "../dns/service.js";
import { appRouter } from "./index.js";

let db: ReturnType<typeof openDb>;
let features: string[];
let csrfOk: boolean;
let calls: string[];

const off = {
	enabled: false,
	active: false,
	listen: null,
	answer: null,
	message: null,
};
const lanSettings = {
	upstreams: [],
	effective: ["192.168.1.1"],
	publicWildcard: false,
};
const dns: DnsService = {
	wanted: () => false,
	status: async () => ({ tailscale: off, lan: off, lanSettings }),
	setEnabled: async (mode, enabled) => {
		calls.push(`setEnabled ${mode} ${enabled}`);
		return { tailscale: { ...off, enabled }, lan: off, lanSettings };
	},
	updateLan: async (upstreams) => {
		calls.push(`updateLan ${upstreams.join(",")}`);
		return { tailscale: off, lan: off, lanSettings };
	},
	setPublicWildcard: async (enabled) => {
		calls.push(`setPublicWildcard ${enabled}`);
		return {
			tailscale: off,
			lan: off,
			lanSettings: { ...lanSettings, publicWildcard: enabled },
		};
	},
	guideContext: async () => ({
		zone: "lab.example.test",
		lanIp: "192.168.1.5",
		routerIp: "192.168.1.1",
	}),
	verify: async (mode) => {
		calls.push(`verify ${mode}`);
		return { mode, at: 1, checks: [] };
	},
	start: async () => undefined,
	stop: () => undefined,
};

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	features = ["gateway"];
	csrfOk = true;
	calls = [];
});

const caller = (signedIn = true) =>
	appRouter.createCaller({
		session: signedIn ? { id: "s1", ownerId: "owner" } : null,
		ip: "10.0.0.9",
		network: "lan",
		services: { dns, gateway: {} },
		deps: {
			db,
			clock: () => 1_800_000_000_000,
			config: { features },
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	} as unknown as Context);

const code = (error: unknown): string | undefined =>
	error instanceof NeoError
		? error.code
		: ((error as { cause?: NeoError }).cause?.code ??
			(error as { code?: string }).code);

describe("network.dns", () => {
	test("every call needs a session", async () => {
		await expect(caller(false).network.dns.status()).rejects.toSatisfy(
			(e) => code(e) === "UNAUTHENTICATED",
		);
	});

	test("every call is UNAVAILABLE while the gateway feature is off", async () => {
		features = ["home"];
		await expect(caller().network.dns.status()).rejects.toSatisfy(
			(e) => code(e) === "UNAVAILABLE",
		);
		await expect(
			caller().network.dns.setEnabled({ mode: "tailscale", enabled: true }),
		).rejects.toBeDefined();
		expect(calls).toEqual([]);
	});

	test("setEnabled needs the CSRF token, and writes one audit row", async () => {
		csrfOk = false;
		await expect(
			caller().network.dns.setEnabled({ mode: "tailscale", enabled: true }),
		).rejects.toSatisfy((e) => code(e) === "FORBIDDEN");
		expect(calls).toEqual([]);
		csrfOk = true;
		const status = await caller().network.dns.setEnabled({
			mode: "tailscale",
			enabled: true,
		});
		expect(status.tailscale.enabled).toBe(true);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => [r.action, r.target]),
		).toEqual([["dns.enable", "tailscale"]]);
	});

	test("hostile input is refused by the schema", async () => {
		for (const input of [
			{ mode: "both", enabled: true },
			{ mode: "tailscale", enabled: "yes" },
			{ mode: "tailscale", enabled: true, extra: 1 },
		])
			await expect(
				caller().network.dns.setEnabled(input as never),
			).rejects.toBeDefined();
		expect(calls).toEqual([]);
	});

	test("verify asks the service and needs the CSRF token", async () => {
		expect(
			await caller().network.dns.verify({ mode: "tailscale" }),
		).toMatchObject({ mode: "tailscale", checks: [] });
		csrfOk = false;
		await expect(
			caller().network.dns.verify({ mode: "tailscale" }),
		).rejects.toSatisfy((e) => code(e) === "FORBIDDEN");
		expect(calls).toEqual(["verify tailscale"]);
	});
});

describe("network.dns (LAN mode)", () => {
	beforeEach(() => {
		features = ["gateway", "gateway.lan-dns"];
	});

	test("without the feature gateway.lan-dns every LAN call is UNAVAILABLE and the service is not touched", async () => {
		features = ["gateway"];
		await expect(
			caller().network.dns.setEnabled({ mode: "lan", enabled: true }),
		).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
		await expect(
			caller().network.dns.verify({ mode: "lan" }),
		).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
		await expect(
			caller().network.dns.lan.update({ upstreams: ["9.9.9.9"] }),
		).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
		await expect(
			caller().network.dns.publicWildcard.set({ enabled: true }),
		).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
		await expect(
			caller().network.dns.routerGuide({ kind: "unifi" }),
		).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
		// Tailscale mode keeps working without it.
		await caller().network.dns.setEnabled({ mode: "tailscale", enabled: true });
		expect(calls).toEqual(["setEnabled tailscale true"]);
	});

	test("lan.update and publicWildcard.set need the CSRF token, and are audited", async () => {
		csrfOk = false;
		await expect(
			caller().network.dns.publicWildcard.set({ enabled: true }),
		).rejects.toSatisfy((e) => code(e) === "FORBIDDEN");
		expect(calls).toEqual([]);
		csrfOk = true;
		await caller().network.dns.lan.update({ upstreams: ["9.9.9.9"] });
		await caller().network.dns.publicWildcard.set({ enabled: true });
		expect(calls).toEqual(["updateLan 9.9.9.9", "setPublicWildcard true"]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toEqual(["dns.lan.update", "dns.wildcard.enable"]);
	});

	test("the schema refuses hostile upstreams and extra fields before the service sees them", async () => {
		for (const upstreams of [
			["1.1.1.1\nport=1"],
			["127.0.0.1"],
			["dns.example.com"],
			["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "9.9.9.9"],
			[1],
		])
			await expect(
				caller().network.dns.lan.update({ upstreams } as never),
			).rejects.toBeDefined();
		await expect(
			caller().network.dns.lan.update({ upstreams: [], extra: 1 } as never),
		).rejects.toBeDefined();
		await expect(
			caller().network.dns.publicWildcard.set({ enabled: "yes" } as never),
		).rejects.toBeDefined();
		expect(calls).toEqual([]);
	});

	test("the router guide is filled from the service and needs a session", async () => {
		const guide = await caller().network.dns.routerGuide({ kind: "unifi" });
		expect(guide.kind).toBe("unifi");
		expect(JSON.stringify(guide.steps)).toContain("192.168.1.5");
		expect(JSON.stringify(guide.steps)).toContain("lab.example.test");
		await expect(
			caller(false).network.dns.routerGuide({ kind: "unifi" }),
		).rejects.toSatisfy((e) => code(e) === "UNAUTHENTICATED");
		await expect(
			caller().network.dns.routerGuide({ kind: "fritzbox" } as never),
		).rejects.toBeDefined();
	});
});

import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
	type HostAddresses,
	type MockCaddy,
} from "@neo/host";
import {
	type GatewayRoute,
	type Machine,
	NeoError,
	type TcpUpstream,
	VSCODE,
} from "@neo/shared";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, publicHostname, setting, stackExposure } from "../db/schema.js";
import {
	machineUpstreamCheck,
	WebAddressService,
} from "../machines/web-address.js";
import type { CertProbe } from "./certs.js";
import { forgetOtherNeod, markOtherNeod } from "./other-neod.js";
import { RouteStore, reserveLabel } from "./routes.js";
import { Gateway, type GatewayDeps, setGatewayLocked } from "./service.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const UPSTREAM = {
	host: "192.168.1.50",
	port: 3000,
	scheme: "http" as const,
	tlsInsecure: false,
};
const STACK = (id: string) => ({ kind: "stack" as const, id });
/** A certificate the gateway serves, without which nothing is newly set to sign-in. */
const served = (): CertProbe => ({
	issuer: "Test CA",
	notAfter: 1_900_000_000_000,
	sans: ["*.lab.example.test"],
});
const MACHINE: Machine = {
	id: "5b1b1b8e-0000-4000-8000-000000000001",
	name: "dev-vm",
	title: null,
	managed: true,
	preset: null,
	os: { family: "linux", label: "Debian" },
	state: "running",
	pausedReason: null,
	busy: null,
	vcpus: 2,
	memoryMiB: 2048,
	maxMemoryMiB: 2048,
	diskCapacityBytes: 1,
	diskAllocationBytes: 1,
	ip: "192.168.122.50",
	ipSource: "lease",
	autostart: false,
	firmware: "bios",
	tpm: false,
	startedAt: 1,
	stoppedAt: null,
	cpuPercent: null,
	memoryUsedMiB: null,
	box: "local",
	offline: false,
};

let dir: string;
let fake: FakeCloudflare;
let caddy: MockCaddy;
let now: number;
let lan: string | null;
let tailscale: string | null;
let logs: string[];
let probe: CertProbe | null;
let gateways: Gateway[];

const cleanup: Array<() => void> = [];
afterEach(async () => {
	for (const g of gateways.splice(0)) g.stop();
	for (const fn of cleanup.splice(0)) fn();
	await fake.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-gateway-test-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	caddy = createMockCaddy();
	now = 1_800_000_000_000;
	lan = "192.168.1.20";
	tailscale = "100.64.0.7";
	logs = [];
	probe = null;
	gateways = [];
});

function setup(over: Partial<GatewayDeps> = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const addresses: HostAddresses = {
		lan: async () => lan,
		lanCidr: async () => (lan ? "192.168.1.0/24" : null),
		tailscale: async () => tailscale,
		router: async () => "192.168.1.1",
		resolvers: async () => ["192.168.1.1"],
		localNetworks: async () => [],
	};
	const units = createMockUnits(["neo-caddy.service"]);
	const gateway = new Gateway({
		db,
		clock: () => now,
		caddy,
		units,
		addresses,
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 5,
		addressPollMs: 20,
		probe: async () => probe,
		log: {
			warn: (_o, m) => logs.push(m),
			error: (_o, m) => logs.push(m),
		},
		...over,
	});
	gateways.push(gateway);
	return { db, gateway, units };
}

const configured = async (over: Partial<GatewayDeps> = {}) => {
	const s = setup(over);
	await s.gateway.configure({ names: NAMES, token: TOKEN });
	return s;
};

describe("configure and the token", () => {
	test("the first call needs a token, and a status says not configured before", async () => {
		const { gateway } = setup();
		expect((await gateway.status()).configured).toBe(false);
		await expect(gateway.configure({ names: NAMES })).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a token is verified, written 0640 to its file, and loaded once with a force", async () => {
		const { gateway } = setup();
		const status = await gateway.configure({ names: NAMES, token: TOKEN });
		expect(status.configured).toBe(true);
		expect(status.token).toMatchObject({
			set: true,
			last4: TOKEN.slice(-4),
			zone: "example.test",
		});
		const file = join(dir, "caddy", "cf-dns-token");
		expect(readFileSync(file, "utf8")).toBe(TOKEN);
		expect(statSync(file).mode & 0o777).toBe(0o640);
		expect(caddy.loads).toHaveLength(1);
		expect(caddy.loads[0]?.force).toBe(true);
	});

	test("the token is nowhere but its file: not in the config, the settings, the audit, the logs or any answer", async () => {
		const { gateway, db } = await configured();
		await gateway.putRoute({
			owner: STACK("grafana"),
			label: "grafana",
			upstream: UPSTREAM,
		});
		await gateway.renew();
		const everything = JSON.stringify({
			loads: caddy.loads,
			settings: db.select().from(setting).all(),
			audit: db.select().from(audit).all(),
			status: await gateway.status(),
			logs,
			routes: gateway.routes(),
			config: await caddy.config(),
		});
		expect(everything).not.toContain(TOKEN);
		expect(everything).not.toContain(TOKEN.slice(0, 20));
		// the requests to Cloudflare carry it in a header only, never in a path
		expect(fake.requests.every((r) => !r.path.includes(TOKEN))).toBe(true);
	});

	test("a token the API rejects is not saved and nothing is loaded", async () => {
		const { gateway } = setup();
		fake.tokens.set(TOKEN, { active: true, zoneRead: true, dnsEdit: false });
		await expect(
			gateway.configure({ names: NAMES, token: TOKEN }),
		).rejects.toThrow("The token cannot edit DNS records in example.test");
		expect((await gateway.status()).token.set).toBe(false);
		expect(caddy.loads).toHaveLength(0);
	});

	test("a later call without a token keeps the saved one; other names need the same zone", async () => {
		const { gateway } = await configured();
		await gateway.configure({ names: { base: "example.test", sub: "home" } });
		expect((await gateway.status()).names?.sub).toBe("home");
		await expect(
			gateway.configure({ names: { base: "other.example", sub: "lab" } }),
		).rejects.toThrow("The saved token belongs to the zone example.test");
	});

	test("a hostile name never reaches the builder", async () => {
		const { gateway } = setup();
		await expect(
			gateway.configure({
				names: { base: "{env.HOME}.example", sub: "lab" },
				token: TOKEN,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(caddy.loads).toHaveLength(0);
	});

	test("checkToken verifies without saving", async () => {
		const { gateway } = setup();
		expect(
			await gateway.checkToken({ base: "example.test", token: TOKEN }),
		).toEqual({
			zone: "example.test",
		});
		expect((await gateway.status()).token.set).toBe(false);
	});
});

describe("apply", () => {
	test("apply loads once for two quick changes", async () => {
		const { gateway } = await configured();
		caddy.loads.length = 0;
		await Promise.all([
			gateway.putRoute({ owner: STACK("a"), label: "aaa", upstream: UPSTREAM }),
			gateway.putRoute({
				owner: STACK("b"),
				label: "bbb",
				upstream: { ...UPSTREAM, port: 3001 },
			}),
		]);
		expect(caddy.loads).toHaveLength(1);
		expect(JSON.stringify(caddy.loads[0]?.config)).toContain(
			"aaa.lab.example.test",
		);
		expect(JSON.stringify(caddy.loads[0]?.config)).toContain(
			"bbb.lab.example.test",
		);
	});

	test("an unchanged config is not loaded again, and renew forces a load", async () => {
		const { gateway } = await configured();
		caddy.loads.length = 0;
		expect(await gateway.apply()).toEqual({
			ok: true,
			changed: false,
			message: null,
		});
		expect(caddy.loads).toHaveLength(0);
		await gateway.renew();
		expect(caddy.loads).toHaveLength(1);
		expect(caddy.loads[0]?.force).toBe(true);
	});

	test("a load whose read-back differs marks the apply failed", async () => {
		const { gateway } = setup();
		caddy.setReadback({ admin: {} });
		await gateway.configure({ names: NAMES, token: TOKEN });
		const status = await gateway.status();
		expect(status.caddy.lastApply).toMatchObject({
			ok: false,
			message: "Caddy did not keep the configuration it was given",
		});
		// the next apply tries again (the hash was not remembered)
		caddy.setReadback(null);
		const again = await gateway.apply();
		expect(again).toMatchObject({ ok: true, changed: true });
	});

	test("a Caddy that refuses the configuration is a failed apply with its reason, not a throw", async () => {
		const { gateway } = setup();
		const refusing = {
			...caddy,
			load: async () => {
				throw new (await import("@neo/shared")).NeoError(
					"INTERNAL",
					"Caddy refused the configuration (400): bad",
				);
			},
		};
		const g = new Gateway({
			db: (gateway as unknown as { db: never }).db,
			clock: () => now,
			caddy: refusing,
			units: createMockUnits(["neo-caddy.service"]),
			addresses: createMockAddresses({ tailscale: createMockTailscale() }),
			panelPort: 8080,
			issuer: "internal",
			acmeCa: "production",
			tokenFile: join(dir, "caddy", "cf-dns-token"),
			cloudflare: { api: fake.api },
			debounceMs: 1,
		});
		gateways.push(g);
		await g.configure({ names: NAMES, token: TOKEN });
		expect((await g.status()).caddy.lastApply).toMatchObject({
			ok: false,
			message: "Caddy refused the configuration (400): bad",
		});
	});

	test("a stopped Caddy is started once through systemd and the load retried", async () => {
		const { gateway, units } = setup();
		caddy.setRunning(false);
		const original = caddy.load.bind(caddy);
		let first = true;
		caddy.load = async (config, opts) => {
			if (first) {
				first = false;
				return original(config, opts);
			}
			return original(config, opts);
		};
		await units.stop("neo-caddy.service");
		units.calls.length = 0;
		// Caddy answers again as soon as the unit is started
		const startOriginal = units.start.bind(units);
		units.start = async (unit) => {
			await startOriginal(unit);
			caddy.setRunning(true);
		};
		const status = await gateway.configure({ names: NAMES, token: TOKEN });
		expect(units.calls.map((c) => c.verb)).toEqual(["start"]);
		expect(status.caddy.lastApply?.ok).toBe(true);
	});

	test("addresses change triggers an apply", async () => {
		const { gateway } = await configured();
		await gateway.start();
		caddy.loads.length = 0;
		tailscale = null;
		await new Promise((r) => setTimeout(r, 120));
		expect(caddy.loads).toHaveLength(1);
		expect(JSON.stringify(caddy.loads[0]?.config)).not.toContain("100.64.0.7");
	});

	test("a mark the command makes or takes away reaches Caddy at the next look", async () => {
		const { gateway, db } = await configured();
		const owner = { kind: "app" as const, id: "secondsecond" };
		await gateway.putRoute({
			owner,
			label: "second",
			upstream: { ...UPSTREAM, port: 443, scheme: "https" },
		});
		await gateway.start();
		const loaded = () => JSON.stringify(caddy.loads.at(-1)?.config);
		caddy.loads.length = 0;
		// as `neo gateway other-neod` does: the database only, no call to the running gateway
		markOtherNeod(db, now, owner, "neo.lab2.example.com");
		await new Promise((r) => setTimeout(r, 120));
		expect(caddy.loads).toHaveLength(1);
		expect(loaded()).toContain('"Host":["neo.lab2.example.com"]');

		caddy.loads.length = 0;
		forgetOtherNeod(db, "app", "secondsecond");
		await new Promise((r) => setTimeout(r, 120));
		expect(caddy.loads).toHaveLength(1);
		expect(loaded()).not.toContain("neo.lab2.example.com");
	});

	test("setTunnel(null) emits no tunnel server and is stored", async () => {
		const { gateway, db } = await configured();
		caddy.loads.length = 0;
		await gateway.setTunnel(null);
		const rows = db.select().from(setting).all();
		expect(rows.find((r) => r.key === "gateway.tunnel")).toBeDefined();
		const config = await caddy.config();
		expect(
			Object.keys(
				(config as { apps: { http: { servers: object } } }).apps.http.servers,
			),
		).toEqual(["internal"]);
		// phase 3 (3.8) defined the fields: a tunnel input adds the `tunnel` server, null takes it away again
		await gateway.setTunnel({
			port: 8444,
			ingressPort: 8091,
			hooksHostname: null,
			panelHostname: null,
			routes: [],
		});
		expect(
			Object.keys(
				((await caddy.config()) as { apps: { http: { servers: object } } }).apps
					.http.servers,
			).sort(),
		).toEqual(["internal", "tunnel"]);
		await gateway.setTunnel(null);
		expect(
			Object.keys(
				((await caddy.config()) as { apps: { http: { servers: object } } }).apps
					.http.servers,
			),
		).toEqual(["internal"]);
	});

	test("nothing is applied before the gateway is configured, and start does not load", async () => {
		const { gateway } = setup();
		await gateway.start();
		expect(caddy.loads).toHaveLength(0);
		expect(await gateway.apply()).toMatchObject({ ok: true, changed: false });
	});

	test("a certificate probe still running when the gateway stops touches nothing afterwards", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const s = await configured({
			probe: async () => {
				calls++;
				await gate;
				return null;
			},
		});
		await vi.waitFor(() => expect(calls).toBeGreaterThan(0), {
			timeout: 30_000,
		});
		// the test ends: the gateway stops and the database closes while the probe is still out
		s.gateway.stop();
		s.db.$client.close();
		release();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect((s.gateway as unknown as { retry?: unknown }).retry).toBeUndefined();
	}, 60_000);

	test("start applies a configured gateway (neod restarted)", async () => {
		const first = await configured();
		first.gateway.stop();
		const db = (first.gateway as unknown as { db: never }).db;
		caddy.loads.length = 0;
		const again = new Gateway({
			db,
			clock: () => now,
			caddy,
			units: createMockUnits(),
			addresses: createMockAddresses({ tailscale: createMockTailscale() }),
			panelPort: 8080,
			issuer: "internal",
			acmeCa: "production",
			tokenFile: join(dir, "caddy", "cf-dns-token"),
			debounceMs: 1,
		});
		gateways.push(again);
		await again.start();
		expect(caddy.loads).toHaveLength(1);
	});
});

describe("routes", () => {
	test("a route is applied, listed and removed again; removal of an absent route is a no-op", async () => {
		const { gateway } = await configured();
		const route = await gateway.putRoute({
			owner: STACK("grafana"),
			label: "grafana",
			upstream: UPSTREAM,
		});
		expect(route.label).toBe("grafana");
		expect(gateway.routes().map((r) => r.label)).toEqual(["grafana"]);
		expect(JSON.stringify(await caddy.config())).toContain(
			"grafana.lab.example.test",
		);
		await gateway.removeRoute(STACK("grafana"));
		expect(gateway.routes()).toEqual([]);
		expect(JSON.stringify(await caddy.config())).not.toContain("grafana.lab");
		caddy.loads.length = 0;
		await gateway.removeRoute(STACK("grafana"));
		expect(caddy.loads).toHaveLength(0);
	});

	test("no address takes the name of the sign-in host while it is reserved", async () => {
		const { gateway, db } = await configured();
		const put = () =>
			gateway.putRoute({
				owner: STACK("a"),
				label: "login",
				upstream: UPSTREAM,
			});
		reserveLabel(db, "login");
		await expect(put()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(gateway.routes()).toEqual([]);
	});

	test("putRoute upserts by owner; a label of another owner is a CONFLICT", async () => {
		const { gateway } = await configured();
		const a = await gateway.putRoute({
			owner: STACK("a"),
			label: "app",
			upstream: UPSTREAM,
		});
		const again = await gateway.putRoute({
			owner: STACK("a"),
			label: "app2",
			upstream: { ...UPSTREAM, port: 4000 },
		});
		expect(again.id).toBe(a.id);
		expect(gateway.routes()).toHaveLength(1);
		await expect(
			gateway.putRoute({
				owner: STACK("b"),
				label: "app2",
				upstream: UPSTREAM,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("several slots of one owner are served; removeRoute takes one, removeOwnerRoutes all and applies once", async () => {
		const { gateway } = await configured();
		for (const slot of ["a", "b", "c"])
			await gateway.putRoute({
				owner: { kind: "stack", id: "media", slot },
				label: `media-${slot}`,
				upstream: { ...UPSTREAM, port: 3000 + slot.charCodeAt(0) },
			});
		await gateway.putRoute({
			owner: STACK("other"),
			label: "other",
			upstream: UPSTREAM,
		});
		const config = JSON.stringify(await caddy.config());
		for (const slot of ["a", "b", "c"])
			expect(config).toContain(`media-${slot}.lab.example.test`);
		await gateway.removeRoute({ kind: "stack", id: "media", slot: "a" });
		expect(gateway.routes().map((r) => r.label)).toEqual([
			"media-b",
			"media-c",
			"other",
		]);
		caddy.loads.length = 0;
		expect(await gateway.removeOwnerRoutes("stack", "media")).toBe(2);
		expect(caddy.loads).toHaveLength(1);
		expect(gateway.routes().map((r) => r.label)).toEqual(["other"]);
		expect(JSON.stringify(await caddy.config())).not.toContain("media-");
		caddy.loads.length = 0;
		expect(await gateway.removeOwnerRoutes("stack", "media")).toBe(0);
		expect(caddy.loads).toHaveLength(0);
	});

	test("a route whose owner breaks the contract (a slot of 17 characters, an uppercase slot, a slot on an app) is refused, not stored (review minor 2)", async () => {
		const { gateway } = await configured();
		for (const owner of [
			{ kind: "stack", id: "media", slot: "a".repeat(17) },
			{ kind: "stack", id: "media", slot: "UPPER" },
			{ kind: "app", id: "x", slot: "a" },
		])
			await expect(
				gateway.putRoute({
					owner: owner as never,
					label: "bad",
					upstream: UPSTREAM,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(gateway.routes().filter((r) => r.label === "bad")).toEqual([]);
		// the label is not held by the refused attempts
		await expect(
			gateway.putRoute({
				owner: STACK("media"),
				label: "bad",
				upstream: UPSTREAM,
			}),
		).resolves.toBeDefined();
	});

	test("a label that only a stack's internal name holds (no route yet, or switched off) is reserved against every other owner (review minors 7 and 8)", async () => {
		const { gateway, db } = await configured();
		db.insert(stackExposure)
			.values({
				id: "aaaaaaaaaaaa",
				stackId: "media",
				label: "held",
				service: "web",
				port: 80,
				enabled: false,
				access: { kind: "any" },
				auth: "none",
				updatedAt: 1,
			})
			.run();
		const uuid = "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11";
		for (const owner of [
			{ kind: "machine", uuid, slot: "x" },
			{ kind: "app", id: "dddddddddddd" },
			{ kind: "stack", id: "other", slot: "bbbbbbbbbbbb" },
			// the right stack but another name of it
			{ kind: "stack", id: "media", slot: "cccccccccccc" },
		])
			await expect(
				gateway.putRoute({
					owner: owner as never,
					label: "held",
					upstream: UPSTREAM,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
		expect(gateway.routes()).toEqual([]);
		// the name itself can be put
		await expect(
			gateway.putRoute({
				owner: { kind: "stack", id: "media", slot: "aaaaaaaaaaaa" },
				label: "held",
				upstream: UPSTREAM,
			}),
		).resolves.toMatchObject({ label: "held" });
	});

	test("routesOf lists every slot of one owner sorted by label, and nothing of another owner", async () => {
		const { gateway } = await configured();
		const uuid = "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11";
		for (const [slot, label] of [
			["x", "zeta"],
			["y", "alpha"],
		] as const)
			await gateway.putRoute({
				owner: { kind: "machine", uuid, slot },
				label,
				upstream: UPSTREAM,
			});
		await gateway.putRoute({
			owner: STACK(uuid),
			label: "stack-with-same-ref",
			upstream: UPSTREAM,
		});
		expect(gateway.routesOf("machine", uuid).map((r) => r.label)).toEqual([
			"alpha",
			"zeta",
		]);
		expect(gateway.routesOf("stack", uuid).map((r) => r.label)).toEqual([
			"stack-with-same-ref",
		]);
		expect(gateway.routesOf("machine", "nope")).toEqual([]);
	});

	test("not configured is UNAVAILABLE; the panel owner, the reserved label and braces are refused", async () => {
		const { gateway } = setup();
		await expect(
			gateway.putRoute({ owner: STACK("a"), label: "app", upstream: UPSTREAM }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await gateway.configure({ names: NAMES, token: TOKEN });
		await expect(
			gateway.putRoute({
				owner: { kind: "panel" },
				label: "app",
				upstream: UPSTREAM,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		for (const label of ["neo", "x{env.HOME}", "a b", "xn--a", "A"]) {
			await expect(
				gateway.putRoute({
					owner: STACK("a"),
					label: label as never,
					upstream: UPSTREAM,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		}
		await expect(
			gateway.putRoute({
				owner: STACK("a"),
				label: "app",
				upstream: { ...UPSTREAM, host: "{env.X}" },
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the default policy refuses loopback, link-local, tailscale and the host's own addresses for every kind", async () => {
		const { gateway } = await configured({
			ownAddresses: () => ["192.168.1.20"],
		});
		for (const host of [
			"127.0.0.1",
			"0.0.0.1",
			"169.254.1.1",
			"224.0.0.1",
			"255.255.255.255",
			"100.64.0.9",
			"192.168.1.20",
		]) {
			for (const owner of [
				STACK("a"),
				{
					kind: "machine" as const,
					uuid: "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11",
				},
			]) {
				await expect(
					gateway.putRoute({
						owner,
						label: "app",
						upstream: { ...UPSTREAM, host },
					}),
				).rejects.toMatchObject({ code: "INVALID" });
			}
		}
	});

	test("two upstream policies of one kind both run and either refuses", async () => {
		const { gateway } = await configured();
		const calls: string[] = [];
		gateway.registerUpstreamPolicy("stack", () => {
			calls.push("one");
		});
		gateway.registerUpstreamPolicy("stack", (u) => {
			calls.push("two");
			if ((u as TcpUpstream).port === 9999)
				throw new (class extends Error {})("no");
		});
		await gateway.putRoute({
			owner: STACK("a"),
			label: "app",
			upstream: UPSTREAM,
		});
		expect(calls).toEqual(["one", "two"]);
		await expect(
			gateway.putRoute({
				owner: STACK("b"),
				label: "bpp",
				upstream: { ...UPSTREAM, port: 9999 },
			}),
		).rejects.toThrow("no");
	});

	test("unregistering a policy removes only that check", async () => {
		const { gateway } = await configured();
		const refuse = () => {
			throw new Error("refused by one");
		};
		const off = gateway.registerUpstreamPolicy("stack", refuse);
		const calls: string[] = [];
		gateway.registerUpstreamPolicy("stack", () => {
			calls.push("two");
		});
		await expect(
			gateway.putRoute({ owner: STACK("a"), label: "app", upstream: UPSTREAM }),
		).rejects.toThrow("refused by one");
		off();
		await gateway.putRoute({
			owner: STACK("a"),
			label: "app",
			upstream: UPSTREAM,
		});
		expect(calls).toEqual(["two"]);
	});
});

describe("route auth and custom app routes (Desktop view)", () => {
	const APP = (id = "abcdefghijkl") => ({ kind: "app" as const, id });
	const loadedRoute = async (host: string) => {
		const config = (await caddy.config()) as {
			apps: {
				http: {
					servers: {
						internal: { routes: Array<{ match?: { host?: string[] }[] }> };
					};
				};
			};
		};
		return config.apps.http.servers.internal.routes.find(
			(r) => r.match?.[0]?.host?.[0] === host,
		);
	};

	test("a new route is `none`; auth `neo` builds the forward-auth route in Caddy", async () => {
		const { gateway } = await configured();
		const plain = await gateway.putRoute({
			owner: STACK("a"),
			label: "plain",
			upstream: UPSTREAM,
		});
		expect(plain.auth).toBe("none");
		const desktop = await gateway.putRoute({
			owner: STACK("b"),
			label: "notes",
			upstream: { ...UPSTREAM, port: 3001 },
			auth: "neo",
		});
		expect(desktop.auth).toBe("neo");
		const text = JSON.stringify(await loadedRoute("notes.lab.example.test"));
		expect(text).toContain("handle_response");
		expect(text).toContain("unix//run/neo/svc-auth.sock");
		expect(
			JSON.stringify(await loadedRoute("plain.lab.example.test")),
		).not.toContain("handle_response");
	});

	test("an upsert without auth keeps the route's choice: moving an upstream never widens a desktop-only route", async () => {
		const { gateway } = await configured();
		await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
			auth: "neo",
		});
		const moved = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: { ...UPSTREAM, port: 4000 },
		});
		expect(moved.auth).toBe("neo");
		expect(gateway.routes()[0]?.auth).toBe("neo");
		const widened = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
			auth: "none",
		});
		expect(widened.auth).toBe("none");
	});

	test("an unknown auth value is refused", async () => {
		const { gateway } = await configured();
		await expect(
			gateway.putRoute({
				owner: STACK("a"),
				label: "x",
				upstream: UPSTREAM,
				auth: "all" as never,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		const r = await gateway.putRoute({
			owner: STACK("a"),
			label: "x",
			upstream: UPSTREAM,
		});
		await expect(
			gateway.setRouteAuth(r.id, "all" as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("setRouteAuth changes only the access, applies, and fails for unknown routes and unconfigured gateways", async () => {
		const { gateway } = setup();
		await expect(
			gateway.setRouteAuth("aaaaaaaaaaaa", "neo"),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await gateway.configure({ names: NAMES, token: TOKEN });
		await expect(
			gateway.setRouteAuth("aaaaaaaaaaaa", "neo"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const r = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
			access: { kind: "lan" },
		});
		const after = await gateway.setRouteAuth(r.id, "neo");
		expect(after).toMatchObject({
			id: r.id,
			auth: "neo",
			label: "notes",
			access: { kind: "lan" },
			upstream: UPSTREAM,
		});
		expect(
			JSON.stringify(await loadedRoute("notes.lab.example.test")),
		).toContain("handle_response");
		await gateway.setRouteAuth(r.id, "none");
		expect(
			JSON.stringify(await loadedRoute("notes.lab.example.test")),
		).not.toContain("handle_response");
	});

	test("a put that narrows while Caddy cannot load it says so, also when it is asked again", async () => {
		const { gateway } = await configured();
		const put = (auth?: "none" | "neo", label = "notes", id = "a") =>
			gateway.putRoute({
				owner: STACK(id),
				label,
				upstream: UPSTREAM,
				...(auth ? { auth } : {}),
			});
		await put();
		const load = caddy.load.bind(caddy);
		const refuse = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		caddy.load = refuse;
		const stillOpen = {
			code: "UNAVAILABLE",
			message: expect.stringContaining("still open"),
		};
		await expect(put("neo")).rejects.toMatchObject(stillOpen);
		await expect(put("neo")).rejects.toMatchObject(stillOpen);
		// a name that is new was never open: it is only not live
		await expect(put("neo", "fresh", "b")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/the name is not live yet/),
		});
		expect(gateway.routes().map((r) => [r.label, r.auth])).toEqual([
			["fresh", "neo"],
			["notes", "neo"],
		]);
		caddy.load = load;
		await expect(put("neo")).resolves.toMatchObject({ auth: "neo" });
		// live now: a later refusal of the same value is not about an open app, and opening is none either
		caddy.load = refuse;
		await expect(put("neo")).resolves.toMatchObject({ auth: "neo" });
		await expect(put("none")).resolves.toMatchObject({ auth: "none" });
	});

	test("the VS Code server starts while Caddy cannot load: its new name is only not reachable yet", async () => {
		const { gateway } = await configured();
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(
			gateway.putRoute({
				owner: { kind: "vscode", id: "host" },
				label: "code-neo",
				upstream: {
					kind: "unix",
					path: `${VSCODE.SOCKET_DIR}/host.sock`,
					scheme: "http",
				},
				auth: "neo",
			}),
		).resolves.toMatchObject({ auth: "neo" });
	});

	test("desktop-only after a sign-in Caddy never loaded is not an opening: the app is still open", async () => {
		probe = served();
		const { gateway } = await configured({
			appLoginSocket: "/run/neo/app-login.sock",
		});
		const { id } = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
		});
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(gateway.setRouteAuth(id, "login")).rejects.toThrow(
			/still open/,
		);
		for (const attempt of [1, 2])
			await expect(
				gateway.setRouteAuth(id, "neo", { widen: true }),
				`attempt ${attempt}`,
			).rejects.toThrow(/still open/);
	});

	const signIn = async (ids: Map<string, string>) => {
		probe = served();
		const { gateway } = await configured({
			appLoginSocket: "/run/neo/app-login.sock",
			audienceOf: (route) => ids.get(route.label) ?? null,
			addressPollMs: 20,
		});
		const address = {
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
		} as const;
		await gateway.putRoute(address);
		const { id } = gateway.routes()[0] as GatewayRoute;
		ids.set("notes", "audience-one");
		await gateway.setRouteAuth(id, "login");
		return { gateway, address };
	};
	const says = async () =>
		/"X-Neo-Leads-To":\["([^"]+)"\]/.exec(
			JSON.stringify(await caddy.config()),
		)?.[1];
	const refusing = async () => {
		throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
	};

	test("each route with sign-in says to neod what it was built for, and a change of it is loaded", async () => {
		const ids = new Map<string, string>();
		const { gateway, address } = await signIn(ids);
		const first = await says();
		expect(first).toMatch(/^audience-one\.[0-9a-f]{32}$/);
		ids.set("notes", "audience-two");
		await gateway.apply();
		expect(await says()).toBe(first?.replace("audience-one", "audience-two"));
		await gateway.putRoute({
			...address,
			upstream: { ...UPSTREAM, port: UPSTREAM.port + 1 },
		});
		expect(await says()).toMatch(/^audience-two\.[0-9a-f]{32}$/);
		expect(await says()).not.toContain(first?.split(".")[1]);
	});

	test("a change to an address with sign-in that Caddy does not load is told, and is tried again by itself", async () => {
		const ids = new Map<string, string>();
		const { gateway, address } = await signIn(ids);
		await gateway.start();
		const load = caddy.load.bind(caddy);
		caddy.load = refusing;
		await expect(
			gateway.putRoute({
				...address,
				upstream: { ...UPSTREAM, port: UPSTREAM.port + 1 },
			}),
		).rejects.toThrow(/not in force.*Caddy refused/);
		expect(gateway.applyFailed()).toBe(true);
		caddy.load = load;
		// the address poll, without anybody asking
		await vi.waitFor(() => expect(gateway.applyFailed()).toBe(false));
		expect(JSON.stringify(await caddy.config())).toContain(
			`:${UPSTREAM.port + 1}`,
		);
	});

	test("what a route says can change with nothing to tell the gateway, and is loaded by itself", async () => {
		const ids = new Map<string, string>();
		const { gateway } = await signIn(ids);
		await gateway.start();
		ids.set("notes", "audience-two");
		await vi.waitFor(async () =>
			expect(await says()).toContain("audience-two"),
		);
	});

	test("an apply that failed before the load is over once the same configuration is confirmed", async () => {
		let broken = false;
		const { gateway } = await configured({
			sleep: () => {
				if (broken) throw new Error("database is locked");
				return undefined;
			},
		});
		await gateway.apply();
		broken = true;
		expect(await gateway.apply()).toMatchObject({ ok: false });
		expect(gateway.applyFailed()).toBe(true);
		broken = false;
		expect(await gateway.apply()).toMatchObject({ ok: true, changed: false });
		expect(gateway.applyFailed()).toBe(false);
	});

	test("after a load neod did not see confirmed, a change back is loaded again", async () => {
		const ids = new Map<string, string>();
		const { gateway, address } = await signIn(ids);
		const read = caddy.config.bind(caddy);
		// Caddy takes the new configuration; neod cannot read it back
		caddy.config = async () => {
			throw new NeoError("UNAVAILABLE", "timed out");
		};
		await expect(
			gateway.putRoute({
				...address,
				upstream: { ...UPSTREAM, port: UPSTREAM.port + 1 },
			}),
		).rejects.toThrow(/not in force/);
		caddy.config = read;
		expect(JSON.stringify(await caddy.config())).toContain(
			`:${UPSTREAM.port + 1}`,
		);
		await gateway.putRoute(address);
		expect(JSON.stringify(await caddy.config())).not.toContain(
			`:${UPSTREAM.port + 1}`,
		);
	});

	test("a public name on another port of the machine is refused in words that claim no more than neod knows", async () => {
		probe = served();
		const { gateway, db } = await configured({
			appLoginSocket: "/run/neo/app-login.sock",
		});
		gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: MACHINE.id,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 8080,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		await expect(
			gateway.putRoute({
				owner: { kind: "machine", uuid: MACHINE.id, slot: "a1a1a1a1a1a1" },
				label: "dev",
				upstream: {
					host: "192.168.122.50",
					port: 3000,
					scheme: "http",
					tlsInsecure: false,
				},
				auth: "login",
			}),
		).rejects.toThrow(
			/The public address vm\.example\.test, open to anyone, reaches the same machine without this sign-in\. Remove it/,
		);
	});

	test("a sign-in is not switched on beside a public name for anyone without the owner's step, by any call", async () => {
		probe = served();
		const { gateway, db } = await configured({
			appLoginSocket: "/run/neo/app-login.sock",
		});
		gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: MACHINE.id,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		const at = (auth: "neo" | "login") =>
			gateway.putRoute({
				owner: { kind: "machine", uuid: MACHINE.id, slot: "a1a1a1a1a1a1" },
				label: "dev",
				upstream: {
					host: "192.168.122.50",
					port: 3000,
					scheme: "http",
					tlsInsecure: false,
				},
				auth,
			});
		const refused =
			/vm\.example\.test lets anyone in without this sign-in.*Remove it/;
		await expect(at("login")).rejects.toThrow(refused);
		expect(gateway.routes()).toEqual([]);
		const { id } = await at("neo");
		await expect(gateway.setRouteAuth(id, "login")).rejects.toThrow(refused);
		await expect(at("login")).rejects.toThrow(refused);
		expect(gateway.routes()[0]?.auth).toBe("neo");
		const asked: string[] = [];
		await gateway.setRouteAuth(id, "login", {
			allow: ({ what }) => {
				asked.push(what);
			},
		});
		expect(asked).toHaveLength(1);
		// what it is already asks nothing
		await at("login");
		await gateway.setRouteAuth(id, "login");
		expect(gateway.routes()[0]?.auth).toBe("login");
	});

	test("a stack's name whose own row asks for sign-in is put again without a question", async () => {
		probe = served();
		const { gateway, db } = await configured({
			appLoginSocket: "/run/neo/app-login.sock",
		});
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "stack",
				stackId: "a",
				hostname: "music.example.test",
				zone: "example.test",
				service: "web",
				port: 3000,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		const row = (id: string, auth: "neo" | "login") =>
			db
				.insert(stackExposure)
				.values({
					id,
					stackId: "a",
					label: id,
					service: "web",
					port: 3000,
					access: { kind: "any" },
					auth,
					updatedAt: 1,
				})
				.run();
		const put = (slot: string) =>
			gateway.putRoute({
				owner: { kind: "stack", id: "a", slot },
				label: slot,
				upstream: UPSTREAM,
				auth: "login",
			});
		row("kept", "login");
		row("fresh", "neo");
		await expect(put("kept")).resolves.toMatchObject({ auth: "login" });
		await expect(put("fresh")).rejects.toThrow(
			/music\.example\.test lets anyone/,
		);
	});

	test("a machine's open address follows the machine to its new address beside one with sign-in", async () => {
		probe = served();
		const { gateway } = await configured({
			appLoginSocket: "/run/neo/app-login.sock",
		});
		gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
		const put = (slot: string, label: string, port: number, host: string) =>
			gateway.putRoute({
				owner: { kind: "machine", uuid: MACHINE.id, slot },
				label,
				upstream: { host, port, scheme: "http", tlsInsecure: false },
			});
		const first = await put("a1a1a1a1a1a1", "dev", 3000, "192.168.122.50");
		await put("b2b2b2b2b2b2", "side", 3001, "192.168.122.50");
		await gateway.setRouteAuth(first.id, "login");
		await expect(
			put("b2b2b2b2b2b2", "side", 3001, "192.168.122.51"),
		).resolves.toMatchObject({ auth: "none" });
		// another port is another thing to reach: that is an opening
		await expect(
			put("b2b2b2b2b2b2", "side", 3002, "192.168.122.51"),
		).rejects.toThrow(/dev asks for sign-in/);
	});

	test("a machine's address set to desktop-only while Caddy cannot load it says the app is still open", async () => {
		const { gateway, db } = await configured();
		gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
		const web = new WebAddressService({
			db,
			gateway,
			machines: () => [MACHINE],
			clock: () => now,
		});
		const input = {
			name: MACHINE.name,
			label: "dev",
			port: 3000,
			scheme: "http" as const,
			tlsInsecure: false,
			opId: "11111111-1111-4111-8111-111111111111",
		};
		const who = { actor: "owner", ip: "192.168.1.9" };
		const { slot } = await web.set(input, who);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		for (const attempt of [1, 2])
			await expect(
				web.set({ ...input, slot, auth: "neo" }, who),
				`attempt ${attempt}`,
			).rejects.toThrow(/still open/);
		expect(gateway.routes()).toMatchObject([{ label: "dev", auth: "neo" }]);
	});

	test("a machine's address that asks for sign-in is not removed or opened beside itself", async () => {
		probe = served();
		const { gateway } = await configured({
			appLoginSocket: "/run/neo/app-login.sock",
		});
		gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
		const put = (
			slot: string,
			label: string,
			port: number,
			auth?: "none" | "neo",
		) =>
			gateway.putRoute({
				owner: { kind: "machine", uuid: MACHINE.id, slot },
				label,
				upstream: {
					host: "192.168.122.50",
					port,
					scheme: "http",
					tlsInsecure: false,
				},
				...(auth ? { auth } : {}),
			});
		const first = await put("a1a1a1a1a1a1", "dev", 3000);
		await gateway.setRouteAuth(first.id, "login");

		// the panel's own way is named first, the command line beside it
		await expect(gateway.removeRoute(first.owner)).rejects.toThrow(
			/open dev itself first under its Sign-in settings \(there while the feature app-login is on\), or with `sudo neo gateway route-auth dev none` on the server/,
		);
		await expect(put("b2b2b2b2b2b2", "side", 3001)).rejects.toThrow(
			/dev asks for sign-in/,
		);
		await put("b2b2b2b2b2b2", "side", 3001, "neo");
		await expect(put("b2b2b2b2b2b2", "side", 3001, "none")).rejects.toThrow(
			/dev asks for sign-in/,
		);
		expect(gateway.routes().map((r) => [r.label, r.auth])).toEqual([
			["dev", "login"],
			["side", "neo"],
		]);
		// the machine itself goes with everything it has
		await expect(
			gateway.removeOwnerRoutes("machine", MACHINE.id),
		).resolves.toBe(2);
	});

	test("narrowing to neod while Caddy cannot load it fails visibly (the app is still open); the choice stays stored, widening does not fail", async () => {
		const { gateway } = await configured();
		const r = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
		});
		const load = caddy.load.bind(caddy);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(gateway.setRouteAuth(r.id, "neo")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("still open"),
		});
		expect(gateway.routes().find((x) => x.id === r.id)?.auth).toBe("neo");
		// the safe direction applies later: once Caddy is back, the next apply puts it in place
		caddy.load = load;
		await gateway.apply({ force: true });
		expect(
			JSON.stringify(await loadedRoute("notes.lab.example.test")),
		).toContain("handle_response");
		// widening with Caddy refusing is not an error of this kind: the stored value is the (more open) choice made
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(gateway.setRouteAuth(r.id, "none")).resolves.toMatchObject({
			auth: "none",
		});
	});

	test("without the sign-in host, nothing is newly set to `login`; an address that holds it keeps being served", async () => {
		const { gateway, db } = await configured();
		const put = (auth?: "login" | "none") =>
			gateway.putRoute({
				owner: STACK("a"),
				label: "notes",
				upstream: UPSTREAM,
				...(auth ? { auth } : {}),
			});
		await expect(put("login")).rejects.toThrow(/not switched on/);
		const r = await put();
		await expect(gateway.setRouteAuth(r.id, "login")).rejects.toThrow(
			/not switched on/,
		);
		expect(gateway.routes()[0]?.auth).toBe("none");
		// stored while the feature was on
		new RouteStore(db, () => now).setAuth(r.id, "login");
		await expect(put("login")).resolves.toMatchObject({ auth: "login" });
		await expect(gateway.setRouteAuth(r.id, "login")).resolves.toMatchObject({
			auth: "login",
		});
	});

	test("nothing is newly set to `login` while there is no valid certificate", async () => {
		const { gateway } = await configured({ appLoginSocket: "/run/login.sock" });
		const r = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
		});
		await expect(gateway.setRouteAuth(r.id, "login")).rejects.toThrow(
			/certificate/,
		);
		expect(gateway.routes()[0]?.auth).toBe("none");
		probe = served();
		await expect(gateway.setRouteAuth(r.id, "login")).resolves.toMatchObject({
			auth: "login",
		});
	});

	test("off `login` only with `widen`", async () => {
		probe = served();
		const { gateway } = await configured({ appLoginSocket: "/run/login.sock" });
		const r = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
			auth: "login",
		});
		for (const auth of ["none", "neo"] as const)
			await expect(gateway.setRouteAuth(r.id, auth)).rejects.toThrow(
				/sign-in with neod/,
			);
		await expect(
			gateway.setRouteAuth(r.id, "none", { widen: true }),
		).resolves.toMatchObject({ auth: "none" });
	});

	test("`login` is served behind the check like desktop-only, and narrowing to it fails visibly too", async () => {
		probe = served();
		const { gateway } = await configured({
			appLoginSocket: "/run/login.sock",
		});
		const r = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
		});
		const load = caddy.load.bind(caddy);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(gateway.setRouteAuth(r.id, "login")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("still open"),
		});
		caddy.load = load;
		await gateway.apply({ force: true });
		expect(
			JSON.stringify(await loadedRoute("notes.lab.example.test")),
		).toContain("handle_response");
	});

	test("knows what the loaded configuration says for a route, and nothing before one was taken", async () => {
		probe = served();
		const { gateway } = await configured({
			appLoginSocket: "/run/login.sock",
		});
		const load = caddy.load.bind(caddy);
		const refuse = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		caddy.load = refuse;
		// an open name that is not loaded is nothing to report, so the put stands
		const { id } = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
		});
		expect(gateway.appliedAuth(id)).toBeNull();
		caddy.load = load;
		await gateway.apply();
		expect(gateway.appliedAuth(id)).toBe("none");
		caddy.load = refuse;
		await expect(gateway.setRouteAuth(id, "login")).rejects.toBeDefined();
		expect(gateway.appliedAuth(id)).toBe("none");
		caddy.load = load;
		await gateway.apply();
		expect(gateway.appliedAuth(id)).toBe("login");
		await gateway.disable();
		expect(gateway.appliedAuth(id)).toBeNull();
	});

	test("the panel origins that may frame: the panel's own, plus published names of the same site, nothing else", async () => {
		let extra: string[] = [];
		const { gateway } = setup({ extraPanelOrigins: () => extra });
		expect(gateway.framePanelOrigins()).toEqual([]);
		await gateway.configure({ names: NAMES, token: TOKEN });
		expect(gateway.framePanelOrigins()).toEqual([
			"https://neo.lab.example.test",
		]);
		extra = [
			"https://neo.example.test",
			"https://panel.other.test",
			"http://neo.example.test",
			"https://neo.example.test; script-src *",
			"https://evil-example.test",
			"https://example.test.evil.test",
			"https://x{env.A}.example.test",
		];
		expect(gateway.framePanelOrigins()).toEqual([
			"https://neo.lab.example.test",
			"https://neo.example.test",
		]);
		// and they reach Caddy's configuration
		const r = await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
			auth: "neo",
		});
		expect(r.auth).toBe("neo");
		expect(
			JSON.stringify(await loadedRoute("notes.lab.example.test")),
		).toContain(
			"frame-ancestors 'self' https://neo.lab.example.test https://neo.example.test",
		);
	});

	test("an app route is checked by the app policy at put; a refusal stores nothing and Caddy is not touched", async () => {
		const { gateway } = await configured();
		gateway.registerUpstreamPolicy("app", (u) => {
			if ((u as TcpUpstream).host === "192.168.1.99")
				throw new NeoError("INVALID", "refused for the test");
		});
		caddy.loads.length = 0;
		await expect(
			gateway.putRoute({
				owner: APP(),
				label: "nas",
				upstream: { ...UPSTREAM, host: "192.168.1.99" },
				auth: "neo",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(gateway.routes()).toEqual([]);
		expect(caddy.loads).toHaveLength(0);
		// the default policy runs first for the app kind too
		await expect(
			gateway.putRoute({
				owner: APP(),
				label: "nas",
				upstream: { ...UPSTREAM, host: "127.0.0.1" },
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		const ok = await gateway.putRoute({
			owner: APP(),
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
			auth: "neo",
		});
		expect(ok.owner).toEqual(APP());
		expect(await loadedRoute("nas.lab.example.test")).toBeDefined();
	});

	test("an app route whose address later collides leaves Caddy's configuration, stays stored and is reported", async () => {
		const { gateway } = await configured();
		const bad = new Set<string>();
		gateway.registerUpstreamPolicy("app", (u) => {
			if (bad.has((u as TcpUpstream).host))
				throw new NeoError("INVALID", "That address belongs to this host");
		});
		const nas = await gateway.putRoute({
			owner: APP(),
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
		});
		await gateway.putRoute({
			owner: STACK("a"),
			label: "notes",
			upstream: UPSTREAM,
		});
		expect(gateway.disabledRoutes()).toEqual([]);
		expect(await loadedRoute("nas.lab.example.test")).toBeDefined();

		bad.add("192.168.1.60");
		await gateway.recheckApps();
		expect(await loadedRoute("nas.lab.example.test")).toBeUndefined();
		// the others are untouched and the route is still stored
		expect(await loadedRoute("notes.lab.example.test")).toBeDefined();
		expect(gateway.routes().map((r) => r.id)).toContain(nas.id);
		expect(gateway.disabledRoutes()).toEqual([
			{ routeId: nas.id, reason: "That address belongs to this host" },
		]);

		// fixed: it comes back
		bad.clear();
		await gateway.recheckApps();
		expect(await loadedRoute("nas.lab.example.test")).toBeDefined();
		expect(gateway.disabledRoutes()).toEqual([]);
	});

	test("the periodic address check re-checks app routes, after the registered refresh", async () => {
		const order: string[] = [];
		const { gateway } = await configured({ addressPollMs: 10_000 });
		const bad = new Set<string>();
		gateway.registerUpstreamPolicy("app", (u) => {
			order.push("policy");
			if (bad.has((u as TcpUpstream).host))
				throw new NeoError("INVALID", "now refused");
		});
		gateway.registerRecheck(async () => {
			order.push("refresh");
			bad.add("192.168.1.60");
		});
		await gateway.putRoute({
			owner: APP(),
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
		});
		order.length = 0;
		await gateway.recheckApps();
		expect(order.slice(0, 2)).toEqual(["refresh", "policy"]);
		expect(await loadedRoute("nas.lab.example.test")).toBeUndefined();
	});

	test("assertRouteUpstream runs the owner's policy on the stored upstream", async () => {
		const { gateway } = await configured();
		const r = await gateway.putRoute({
			owner: APP(),
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
		});
		expect(() => gateway.assertRouteUpstream(r)).not.toThrow();
		gateway.registerUpstreamPolicy("app", () => {
			throw new NeoError("INVALID", "no longer");
		});
		expect(() => gateway.assertRouteUpstream(r)).toThrow("no longer");
	});
});

describe("certificate state and status", () => {
	const wildcard = (notAfter: number): CertProbe => ({
		issuer: "Caddy Local Authority",
		notAfter,
		sans: ["*.lab.example.test"],
	});

	test("none before the gateway is configured", async () => {
		const { gateway } = setup();
		expect((await gateway.status()).certificate.state).toBe("none");
	});

	test("pending until the wildcard certificate is served, failed after ten minutes", async () => {
		const { gateway } = await configured();
		expect((await gateway.status()).certificate.state).toBe("pending");
		now += 11 * 60_000;
		const status = await gateway.status();
		expect(status.certificate.state).toBe("failed");
		expect(status.certificate.message).toContain(
			"sudo journalctl -u neo-caddy",
		);
	});

	test("valid with its issuer and notAfter, expiring under 14 days, failed when expired", async () => {
		probe = wildcard(now + 60 * 86_400_000);
		const { gateway } = await configured({ issuer: "acme" });
		await new Promise((r) => setTimeout(r, 30));
		expect((await gateway.status()).certificate).toMatchObject({
			state: "valid",
			issuer: "Caddy Local Authority",
			notAfter: now + 60 * 86_400_000,
		});
		now += 50 * 86_400_000 + 1;
		expect((await gateway.status()).certificate.state).toBe("expiring");
		now += 20 * 86_400_000;
		expect((await gateway.status()).certificate.state).toBe("failed");
	});

	test("the internal CA's 12 hour certificates are valid until the last hour", async () => {
		probe = wildcard(now + 12 * 3_600_000);
		const { gateway } = await configured();
		await new Promise((r) => setTimeout(r, 30));
		expect((await gateway.status()).certificate.state).toBe("valid");
		now += 11 * 3_600_000 + 1;
		expect((await gateway.status()).certificate.state).toBe("expiring");
		now += 3_600_000;
		expect((await gateway.status()).certificate.state).toBe("failed");
	});

	test("a certificate that does not cover the panel's name is not valid", async () => {
		probe = {
			issuer: "x",
			notAfter: now + 60 * 86_400_000,
			sans: ["*.other.example"],
		};
		const { gateway } = await configured();
		await new Promise((r) => setTimeout(r, 30));
		expect((await gateway.status()).certificate.state).toBe("pending");
	});

	test("status reports caddy, listen addresses and the panel url", async () => {
		const { gateway } = await configured();
		const status = await gateway.status();
		expect(status).toMatchObject({
			configured: true,
			panelUrl: "https://neo.lab.example.test",
			acmeCa: expect.stringMatching(/^(production|staging)$/),
			issuer: "internal",
			panelOrigins: ["https://neo.lab.example.test"],
			listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
			caddy: { running: true, version: "v2.11.8", lastApply: { ok: true } },
			locked: false,
		});
		caddy.setRunning(false);
		expect((await gateway.status()).caddy).toMatchObject({
			running: false,
			version: null,
		});
	});

	test("onChange gets a status after an apply, and stops after the unsubscribe", async () => {
		const { gateway } = setup();
		const seen: boolean[] = [];
		const off = gateway.onChange((s) => seen.push(s.configured));
		await gateway.configure({ names: NAMES, token: TOKEN });
		await new Promise((r) => setTimeout(r, 20));
		expect(seen.length).toBeGreaterThan(0);
		off();
		const count = seen.length;
		await gateway.renew();
		await new Promise((r) => setTimeout(r, 20));
		expect(seen).toHaveLength(count);
	});
});

describe("disable and lock", () => {
	test("disable loads the bootstrap config and keeps the token; locked refuses it", async () => {
		const { gateway } = await configured();
		gateway.setLocked(true);
		await expect(gateway.disable()).rejects.toMatchObject({ code: "CONFLICT" });
		gateway.setLocked(false);
		await gateway.disable();
		expect(await caddy.config()).toEqual({
			admin: {
				listen: "unix//run/neo-caddy/admin.sock|0660",
				config: { persist: true },
			},
		});
		const status = await gateway.status();
		expect(status).toMatchObject({ configured: false, token: { set: true } });
	});

	test("other names while locked are CONFLICT and change nothing; the same names with a new token stay allowed", async () => {
		const { gateway } = await configured();
		gateway.setLocked(true);
		const loads = caddy.loads.length;
		const requests = fake.requests.length;
		for (const names of [
			{ base: "example.test", sub: "home" },
			{ base: "other.example.test", sub: "lab" },
		])
			await expect(
				gateway.configure({ names, token: TOKEN }),
			).rejects.toSatisfy(
				(e: unknown) =>
					(e as { code?: string }).code === "CONFLICT" &&
					String((e as Error).message).includes("sudo neo gateway unlock"),
			);
		expect(gateway.names()).toEqual(NAMES);
		expect(caddy.loads).toHaveLength(loads);
		expect(fake.requests).toHaveLength(requests);
		// A token-only update keeps the names and so the origin and the certificate the lock was proven with.
		await gateway.configure({ names: NAMES, token: TOKEN });
		expect(gateway.names()).toEqual(NAMES);
	});

	test("the lock is read from the database on every call, as `neo gateway unlock` writes it", async () => {
		const { db, gateway } = await configured();
		const other = { base: "example.test", sub: "home" };
		// The CLI opens the database by itself and never talks to the running service.
		setGatewayLocked(db, true, now);
		await expect(
			gateway.configure({ names: other, token: TOKEN }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		setGatewayLocked(db, false, now);
		await gateway.configure({ names: other, token: TOKEN });
		expect(gateway.names()).toEqual(other);
	});

	test("a Save that is waiting for Cloudflare does not write back the lock it saw before (n-3)", async () => {
		// `neo gateway unlock` runs in its own process while a token-only Save waits for Cloudflare: the Save must keep the
		// unlocked row, and (the other order) must not drop a lock that was set meanwhile.
		let hook: (() => void) | null = null;
		const db1 = setup({
			cloudflare: {
				api: fake.api,
				fetch: async (input, init) => {
					const run = hook;
					hook = null;
					run?.();
					return fetch(input, init);
				},
			},
		});
		await db1.gateway.configure({ names: NAMES, token: TOKEN });
		db1.gateway.setLocked(true);
		hook = () => setGatewayLocked(db1.db, false, now);
		await db1.gateway.configure({ names: NAMES, token: TOKEN });
		expect(db1.gateway.locked()).toBe(false);
		hook = () => setGatewayLocked(db1.db, true, now);
		await db1.gateway.configure({ names: NAMES, token: TOKEN });
		expect(db1.gateway.locked()).toBe(true);
	});

	test("a rename that was checked before the lock was set is refused when it is saved (n-3)", async () => {
		let hook: (() => void) | null = null;
		const { db, gateway } = setup({
			cloudflare: {
				api: fake.api,
				fetch: async (input, init) => {
					const run = hook;
					hook = null;
					run?.();
					return fetch(input, init);
				},
			},
		});
		await gateway.configure({ names: NAMES, token: TOKEN });
		hook = () => setGatewayLocked(db, true, now);
		await expect(
			gateway.configure({
				names: { base: "example.test", sub: "home" },
				token: TOKEN,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(gateway.names()).toEqual(NAMES);
	});

	test("setLocked records the time", async () => {
		const { gateway } = await configured();
		gateway.setLocked(true);
		expect(gateway.locked()).toBe(true);
		gateway.setLocked(false);
		expect(gateway.locked()).toBe(false);
	});
});

describe("publicWildcard", () => {
	test("without names and a token it is CONFLICT and Cloudflare is not asked", async () => {
		const { gateway } = setup();
		await expect(gateway.publicWildcard("192.168.1.5")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(fake.requests.filter((r) => r.path.includes("dns_records"))).toEqual(
			[],
		);
	});

	test("creates the record with the saved token in the zone of the check, and deletes it again", async () => {
		const { gateway } = await configured();
		await gateway.publicWildcard("192.168.1.5");
		const zoneId = [...fake.zones.values()][0] as string;
		expect(fake.records.get(zoneId)).toMatchObject([
			{
				type: "A",
				name: "*.lab.example.test",
				content: "192.168.1.5",
				proxied: false,
			},
		]);
		await gateway.publicWildcard(null);
		expect(fake.records.get(zoneId)).toEqual([]);
	});

	test("a token file that is gone is CONFLICT with the way out", async () => {
		const { gateway } = await configured();
		gateway.forgetToken();
		// forgetToken clears the setting too, so the first check fires; with only the file gone:
		await expect(gateway.publicWildcard("192.168.1.5")).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});
});

describe("after the upgrade to many names (review N1)", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	function dbBefore0027() {
		const folder = mkdtempSync(join(tmpdir(), "neo-gw-before-0027-"));
		cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 26);
		mkdirSync(join(folder, "meta"));
		writeFileSync(
			join(folder, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(
				join(drizzleDir, `${e.tag}.sql`),
				join(folder, `${e.tag}.sql`),
			);
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: folder });
		return db;
	}

	test("a machine's web address can still be saved when an old stack name had the same label", async () => {
		const uuid = "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11";
		const db = dbBefore0027();
		db.$client
			.prepare(
				"insert into stack (id, name, source_kind, source, tags, description, auto_deploy, restart_policy, hooks, limits, lan_access, internal, created_at, updated_at) values ('media', 'media', 'inline', '{}', '[]', '', '{}', 'compose', '{}', '{}', 0, null, 7, 7)",
			)
			.run();
		// an old, switched-off name; the machine took the label after that
		db.$client
			.prepare(
				"insert into stack_exposure (stack_id, label, service, port, enabled, access, updated_at) values ('media', 'held', 'web', 80, 0, '{\"kind\":\"any\"}', 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values ('bbbbbbbbbbbb', 'held', 'machine', ?, ?, '{\"kind\":\"any\"}', 1, 1)",
			)
			.run(uuid, JSON.stringify(UPSTREAM));

		runMigrations(db);

		const { gateway } = setup({ db });
		await gateway.configure({ names: NAMES, token: TOKEN });
		const slot = (
			db.$client
				.prepare(
					"select owner_slot from gateway_route where id = 'bbbbbbbbbbbb'",
				)
				.get() as { owner_slot: string }
		).owner_slot;
		await expect(
			gateway.putRoute({
				owner: { kind: "machine", uuid, slot },
				label: "held",
				upstream: { ...UPSTREAM, port: 3001 },
			}),
		).resolves.toMatchObject({ id: "bbbbbbbbbbbb", label: "held" });
	});
});

describe("the state lock's unlock certificate", () => {
	const automate = () => {
		const cfg = caddy.loads.at(-1)?.config as {
			apps: { tls: { certificates: { automate: string[] } } };
		};
		return cfg.apps.tls.certificates.automate;
	};

	test("without the flag the loaded configuration has only the wildcard, and the hook is not asked for anything", async () => {
		let calls = 0;
		await configured({ onLoaded: () => void calls++ });
		expect(automate()).toEqual(["*.lab.example.test"]);
		// the hook runs after a load all the same (it belongs to whoever set it), but the flag is what changes the content
		expect(calls).toBeGreaterThan(0);
	});

	test("with the flag the panel name is automated too, and onLoaded runs after Caddy took the configuration", async () => {
		const order: string[] = [];
		await configured({
			unlockCertificate: true,
			onLoaded: () => {
				order.push(`loaded:${caddy.loads.length > 0 ? "has-config" : "none"}`);
			},
		});
		expect(automate()).toEqual(["*.lab.example.test", "neo.lab.example.test"]);
		expect(order[0]).toBe("loaded:has-config");
	});

	test("a hook that throws never fails the apply", async () => {
		const { gateway } = await configured({
			unlockCertificate: true,
			onLoaded: () => {
				throw new Error("boom");
			},
		});
		expect((await gateway.status()).configured).toBe(true);
		expect(logs.join("\n")).not.toContain("boom");
	});
});

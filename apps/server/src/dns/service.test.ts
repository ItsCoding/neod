import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockUnits, type MockUnits } from "@neo/host";
import { type GatewayNames, type GatewayStatus, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { QueryA } from "./resolver.js";
import { Dns, readDnsSettings } from "./service.js";

const NAMES: GatewayNames = { base: "example.test", sub: "lab" };
const ZONE = "lab.example.test";
const PANEL = `neo.${ZONE}`;

let dir: string;
let db: ReturnType<typeof openDb>;
let units: MockUnits;
let names: GatewayNames | null;
let tsIp: string | null;
let certState: GatewayStatus["certificate"]["state"];
let listeners: Array<(s: GatewayStatus) => void>;
let asked: Array<{ server: string; name: string }>;
let answers: (server: string, name: string) => ReturnType<QueryA>;
let unitFails: boolean;
let lanIp: string | null;
let routerIp: string | null;
let resolvers: string[];
let wildcardCalls: Array<string | null>;
let wildcardFails: boolean;

const gateway = () => ({
	names: () => names,
	status: async () =>
		({
			certificate: {
				state: certState,
				issuer: "Caddy Local Authority",
				notAfter: null,
				message: certState === "valid" ? null : "No certificate yet",
			},
		}) as unknown as GatewayStatus,
	onChange: (l: (s: GatewayStatus) => void) => {
		listeners.push(l);
		return () => {
			listeners = listeners.filter((x) => x !== l);
		};
	},
	publicWildcard: async (ip: string | null) => {
		if (wildcardFails)
			throw new NeoError("INVALID", "The token cannot edit DNS");
		wildcardCalls.push(ip);
	},
});

const make = (lockedDir?: string) =>
	new Dns({
		db,
		clock: () => 1_800_000_000_000,
		gateway: gateway(),
		units,
		addresses: {
			lan: async () => lanIp,
			lanCidr: async () => "192.168.1.0/24",
			tailscale: async () => tsIp,
			router: async () => routerIp,
			resolvers: async () => resolvers,
			localNetworks: async () => [],
		},
		dir,
		...(lockedDir === undefined ? {} : { lockedDir }),
		queryA: async (server, name) => {
			asked.push({ server, name });
			return answers(server, name);
		},
		publicResolver: "9.9.9.9",
		tailscaleResolver: "100.100.100.100",
		reconcileMs: 10_000,
	});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-dns-"));
	db = openDb(":memory:");
	runMigrations(db);
	units = createMockUnits([]);
	names = NAMES;
	tsIp = "100.64.0.7";
	certState = "valid";
	listeners = [];
	asked = [];
	unitFails = false;
	lanIp = "192.168.1.5";
	routerIp = "192.168.1.1";
	resolvers = ["192.168.1.1"];
	wildcardCalls = [];
	wildcardFails = false;
	answers = () => Promise.resolve({ rcode: "NXDOMAIN", addresses: [] });
	const restart = units.restart.bind(units);
	units.restart = async (unit) => {
		if (unitFails) throw new Error("systemctl failed");
		return restart(unit);
	};
});
afterEach(() => {
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const code = (error: unknown) => (error as NeoError).code;

describe("Dns service", () => {
	test("status of a fresh service: both instances off", async () => {
		expect(await make().status()).toEqual({
			tailscale: {
				enabled: false,
				active: false,
				listen: null,
				answer: null,
				message: null,
			},
			lan: {
				enabled: false,
				active: false,
				listen: null,
				answer: null,
				message: null,
			},
			lanSettings: {
				upstreams: [],
				effective: ["192.168.1.1"],
				publicWildcard: false,
			},
		});
	});

	test("whether an instance should run: never set up, on, switched off, and on without its file", async () => {
		const dns = make();
		expect([dns.wanted("lan"), dns.wanted("tailscale")]).toEqual([
			false,
			false,
		]);
		await dns.setEnabled("tailscale", true);
		expect(dns.wanted("tailscale")).toBe(true);
		expect(dns.wanted("lan")).toBe(false);
		rmSync(join(dir, "ts.conf"));
		expect(dns.wanted("tailscale")).toBeNull();
		await dns.setEnabled("tailscale", false);
		expect(dns.wanted("tailscale")).toBe(false);
		// the public wildcard stands in for the home network's instance
		await dns.setEnabled("lan", true);
		expect(dns.wanted("lan")).toBe(true);
		await dns.setPublicWildcard(true);
		expect(dns.wanted("lan")).toBe(false);
	});

	test("enable without a Tailscale address is CONFLICT and writes nothing", async () => {
		tsIp = null;
		await expect(make().setEnabled("tailscale", true)).rejects.toSatisfy(
			(e) =>
				code(e) === "CONFLICT" &&
				String((e as Error).message).includes("Tailscale"),
		);
		expect(existsSync(join(dir, "ts.conf"))).toBe(false);
		expect(units.calls).toEqual([]);
		expect(readDnsSettings(db).tailscale.enabled).toBe(false);
	});

	test("enable without a configured gateway is CONFLICT", async () => {
		names = null;
		await expect(make().setEnabled("tailscale", true)).rejects.toSatisfy(
			(e) => code(e) === "CONFLICT",
		);
		expect(existsSync(join(dir, "ts.conf"))).toBe(false);
	});

	test("enable writes the file (0640), restarts the unit and reports it active", async () => {
		const status = await make().setEnabled("tailscale", true);
		expect(status.tailscale).toMatchObject({
			enabled: true,
			active: true,
			listen: "100.64.0.7",
			answer: "100.64.0.7",
			message: null,
		});
		const file = join(dir, "ts.conf");
		expect(readFileSync(file, "utf8")).toContain(`address=/${ZONE}/100.64.0.7`);
		expect(statSync(file).mode & 0o777).toBe(0o640);
		expect(units.calls).toEqual([
			{ verb: "restart", unit: "neo-dns-ts.service" },
		]);
		expect(readDnsSettings(db).tailscale.enabled).toBe(true);
	});

	test("a unit that cannot start leaves nothing behind: setting off, file gone", async () => {
		unitFails = true;
		await expect(make().setEnabled("tailscale", true)).rejects.toSatisfy(
			(e) =>
				code(e) === "UNAVAILABLE" &&
				String((e as Error).message).includes("journalctl"),
		);
		expect(existsSync(join(dir, "ts.conf"))).toBe(false);
		expect(readDnsSettings(db).tailscale.enabled).toBe(false);
	});

	test("disable removes the file, stops the unit and turns the setting off", async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		units.calls.length = 0;
		const status = await dns.setEnabled("tailscale", false);
		expect(status.tailscale).toMatchObject({ enabled: false, active: false });
		expect(existsSync(join(dir, "ts.conf"))).toBe(false);
		expect(units.calls).toEqual([{ verb: "stop", unit: "neo-dns-ts.service" }]);
	});

	test("an ip change re-renders and restarts; the same ip does not", async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		units.calls.length = 0;
		await dns.reconcile();
		expect(units.calls).toEqual([]);
		tsIp = "100.64.0.9";
		await dns.reconcile();
		expect(readFileSync(join(dir, "ts.conf"), "utf8")).toContain(
			"listen-address=100.64.0.9\n",
		);
		expect(units.calls).toEqual([
			{ verb: "restart", unit: "neo-dns-ts.service" },
		]);
	});

	test("a change of the names re-renders the zone", async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		names = { base: "other.test", sub: "home" };
		await dns.reconcile();
		expect(readFileSync(join(dir, "ts.conf"), "utf8")).toContain(
			"address=/home.other.test/100.64.0.7",
		);
	});

	test("a unit that went down is started again by the next reconcile", async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		await units.stop("neo-dns-ts.service");
		units.calls.length = 0;
		await dns.reconcile();
		expect(units.calls).toEqual([
			{ verb: "start", unit: "neo-dns-ts.service" },
		]);
	});

	test("while Tailscale has no address the file is left alone and the status says why", async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		const before = readFileSync(join(dir, "ts.conf"), "utf8");
		tsIp = null;
		await dns.reconcile();
		expect(readFileSync(join(dir, "ts.conf"), "utf8")).toBe(before);
		expect((await dns.status()).tailscale.message).toContain("Tailscale");
	});

	test("reconcile does nothing while the instance is off", async () => {
		await make().reconcile();
		expect(existsSync(join(dir, "ts.conf"))).toBe(false);
		expect(units.calls).toEqual([]);
	});

	test("a gateway change triggers a reconcile after start", async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		await dns.start();
		tsIp = "100.64.0.11";
		for (const l of listeners) l({} as GatewayStatus);
		await vi.waitFor(() =>
			expect(readFileSync(join(dir, "ts.conf"), "utf8")).toContain(
				"100.64.0.11",
			),
		);
		dns.stop();
		expect(listeners).toHaveLength(0);
	});

	test("a file somebody else left is replaced, not appended to", async () => {
		writeFileSync(join(dir, "ts.conf"), "port=5353\n");
		await make().setEnabled("tailscale", true);
		expect(readFileSync(join(dir, "ts.conf"), "utf8")).not.toContain("5353");
	});
});

describe("Dns Verify (Tailscale)", () => {
	const good: typeof answers = (server, name) => {
		if (server === "100.64.0.7" && name === "example.com")
			return Promise.resolve({ rcode: "REFUSED", addresses: [] });
		if (server === "100.64.0.7" || server === "100.100.100.100")
			return Promise.resolve({ rcode: "NOERROR", addresses: ["100.64.0.7"] });
		return Promise.resolve({ rcode: "NXDOMAIN", addresses: [] });
	};

	const run = async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		const result = await dns.verify("tailscale");
		return Object.fromEntries(result.checks.map((c) => [c.id, c]));
	};

	test("everything right: every check passes and has no fix", async () => {
		answers = good;
		const checks = await run();
		expect(Object.keys(checks)).toEqual([
			"unit",
			"panel-name",
			"wildcard",
			"refuses-others",
			"certificate",
			"public-dns",
			"split-dns",
		]);
		for (const c of Object.values(checks)) {
			expect(c.state, c.id).toBe("pass");
			expect(c.fix).toBeNull();
		}
	});

	test("the result carries the mode and the time", async () => {
		answers = good;
		const dns = make();
		await dns.setEnabled("tailscale", true);
		expect(await dns.verify("tailscale")).toMatchObject({
			mode: "tailscale",
			at: 1_800_000_000_000,
		});
	});

	test("the unit is not running: fail with the fix", async () => {
		answers = good;
		const dns = make();
		await dns.setEnabled("tailscale", true);
		await units.stop("neo-dns-ts.service");
		const unit = (await dns.verify("tailscale")).checks.find(
			(c) => c.id === "unit",
		);
		expect(unit).toMatchObject({ state: "fail" });
		expect(unit?.fix).toContain("neo-dns-ts");
	});

	test("the panel name answers another address: fail", async () => {
		answers = (server, name) =>
			server === "100.64.0.7" && name === PANEL
				? Promise.resolve({ rcode: "NOERROR", addresses: ["10.0.0.1"] })
				: good(server, name);
		const checks = await run();
		expect(checks["panel-name"]?.state).toBe("fail");
		expect(checks["panel-name"]?.fix).not.toBeNull();
	});

	test("the random name under the zone is asked and must answer the same", async () => {
		answers = (server, name) =>
			server === "100.64.0.7" && /^verify-[0-9a-f]{6}\./.test(name)
				? Promise.resolve({ rcode: "NXDOMAIN", addresses: [] })
				: good(server, name);
		const checks = await run();
		expect(checks.wildcard?.state).toBe("fail");
		expect(
			asked.filter((a) =>
				/^verify-[0-9a-f]{6}\.lab\.example\.test$/.test(a.name),
			),
		).toHaveLength(1);
	});

	test("another domain that is answered is a fail (an open resolver)", async () => {
		answers = (server, name) =>
			name === "example.com"
				? Promise.resolve({ rcode: "NOERROR", addresses: ["93.184.216.34"] })
				: good(server, name);
		const checks = await run();
		expect(checks["refuses-others"]?.state).toBe("fail");
	});

	test.each([
		["expiring", "warn"],
		["pending", "fail"],
		["failed", "fail"],
		["none", "fail"],
	] as const)("certificate %s is %s", async (state, want) => {
		answers = good;
		certState = state;
		expect((await run()).certificate?.state).toBe(want);
	});

	test("a public A record is a warn with the Cloudflare fix", async () => {
		answers = (server, name) =>
			server === "9.9.9.9"
				? Promise.resolve({ rcode: "NOERROR", addresses: ["203.0.113.9"] })
				: good(server, name);
		const checks = await run();
		expect(checks["public-dns"]?.state).toBe("warn");
		expect(checks["public-dns"]?.fix).toContain("Cloudflare");
	});

	test("a public resolver that does not answer skips that check", async () => {
		answers = (server, name) =>
			server === "9.9.9.9"
				? Promise.resolve({ rcode: "TIMEOUT", addresses: [] })
				: good(server, name);
		expect((await run())["public-dns"]?.state).toBe("skipped");
	});

	test("split DNS missing: fail with the exact admin console steps", async () => {
		answers = (server, name) =>
			server === "100.100.100.100"
				? Promise.resolve({ rcode: "NXDOMAIN", addresses: [] })
				: good(server, name);
		const checks = await run();
		expect(checks["split-dns"]?.state).toBe("fail");
		expect(checks["split-dns"]?.fix).toBe(
			`Tailscale admin console > DNS > Add nameserver > Custom: 100.64.0.7, Restrict to domain: ${ZONE}`,
		);
	});

	test("Tailscale not running: the checks that need it are skipped, none is sent to a resolver for it", async () => {
		answers = good;
		const dns = make();
		await dns.setEnabled("tailscale", true);
		tsIp = null;
		asked.length = 0;
		const result = await dns.verify("tailscale");
		const by = Object.fromEntries(result.checks.map((c) => [c.id, c.state]));
		expect(by["panel-name"]).toBe("skipped");
		expect(by.wildcard).toBe("skipped");
		expect(by["refuses-others"]).toBe("skipped");
		expect(by["split-dns"]).toBe("skipped");
		expect(asked.every((a) => a.server === "9.9.9.9")).toBe(true);
	});

	test("the zone's names go to the instance, the tailnet resolver and one public resolver, nowhere else", async () => {
		answers = good;
		await run();
		expect(new Set(asked.map((a) => a.server))).toEqual(
			new Set(["100.64.0.7", "9.9.9.9", "100.100.100.100"]),
		);
		for (const a of asked)
			if (a.server === "9.9.9.9") expect(a.name).toBe(PANEL);
	});

	test("no names: one failed check, no query", async () => {
		const dns = make();
		names = null;
		const result = await dns.verify("tailscale");
		expect(result.checks).toHaveLength(1);
		expect(result.checks[0]).toMatchObject({ id: "names", state: "fail" });
		expect(asked).toEqual([]);
	});
});

describe("Dns service (LAN mode)", () => {
	const lanConf = () => readFileSync(join(dir, "lan.conf"), "utf8");

	test("enable writes lan.conf for the LAN address and restarts only the LAN unit", async () => {
		const status = await make().setEnabled("lan", true);
		expect(status.lan).toMatchObject({
			enabled: true,
			active: true,
			listen: "192.168.1.5",
			answer: "192.168.1.5",
			message: null,
		});
		expect(lanConf()).toContain("listen-address=192.168.1.5\n");
		expect(lanConf()).toContain(`address=/${ZONE}/192.168.1.5\n`);
		expect(lanConf()).toContain("stop-dns-rebind\n");
		expect(lanConf()).toContain(`rebind-domain-ok=/${ZONE}/\n`);
		expect(statSync(join(dir, "lan.conf")).mode & 0o777).toBe(0o640);
		expect(existsSync(join(dir, "ts.conf"))).toBe(false);
		expect(units.calls).toEqual([
			{ verb: "restart", unit: "neo-dns-lan.service" },
		]);
		expect(readDnsSettings(db).lan.enabled).toBe(true);
	});

	test("the default upstreams are the host's resolvers without its own addresses and without loopback", async () => {
		resolvers = ["127.0.0.53", "192.168.1.5", "100.64.0.7", "192.168.1.1"];
		const dns = make();
		await dns.setEnabled("lan", true);
		expect(lanConf()).toContain("server=192.168.1.1\n");
		expect(lanConf()).not.toContain("server=127.0.0.53");
		expect(lanConf()).not.toContain("server=192.168.1.5");
		expect(lanConf()).not.toContain("server=100.64.0.7");
		expect((await dns.status()).lanSettings).toEqual({
			upstreams: [],
			effective: ["192.168.1.1"],
			publicWildcard: false,
		});
	});

	test("without a usable resolver the upstreams are two public ones", async () => {
		resolvers = ["127.0.0.53"];
		await make().setEnabled("lan", true);
		expect(lanConf()).toContain("server=1.1.1.1\nserver=9.9.9.9\n");
	});

	test("enable without a LAN address is CONFLICT and writes nothing", async () => {
		lanIp = null;
		await expect(make().setEnabled("lan", true)).rejects.toSatisfy(
			(e) =>
				code(e) === "CONFLICT" &&
				String((e as Error).message).includes("LAN address"),
		);
		expect(existsSync(join(dir, "lan.conf"))).toBe(false);
		expect(units.calls).toEqual([]);
	});

	test("the two instances are independent", async () => {
		const dns = make();
		await dns.setEnabled("tailscale", true);
		await dns.setEnabled("lan", true);
		const both = await dns.setEnabled("tailscale", false);
		expect(both.tailscale.enabled).toBe(false);
		expect(both.lan).toMatchObject({ enabled: true, active: true });
		expect(existsSync(join(dir, "ts.conf"))).toBe(false);
		expect(existsSync(join(dir, "lan.conf"))).toBe(true);
	});

	test("updating the upstreams re-renders and restarts a running instance", async () => {
		const dns = make();
		await dns.setEnabled("lan", true);
		units.calls.length = 0;
		const status = await dns.updateLan(["9.9.9.9", "2620:fe::fe"]);
		expect(lanConf()).toContain("server=9.9.9.9\nserver=2620:fe::fe\n");
		expect(units.calls).toEqual([
			{ verb: "restart", unit: "neo-dns-lan.service" },
		]);
		expect(status.lanSettings).toMatchObject({
			upstreams: ["9.9.9.9", "2620:fe::fe"],
			effective: ["9.9.9.9", "2620:fe::fe"],
		});
		// Empty goes back to the host's own.
		await dns.updateLan([]);
		expect(lanConf()).toContain("server=192.168.1.1\n");
	});

	test("upstreams are saved while the instance is off, and nothing is started", async () => {
		await make().updateLan(["9.9.9.9"]);
		expect(readDnsSettings(db).lan.upstreams).toEqual(["9.9.9.9"]);
		expect(existsSync(join(dir, "lan.conf"))).toBe(false);
		expect(units.calls).toEqual([]);
	});

	test.each([
		["loopback", ["127.0.0.1"]],
		["this host", ["192.168.1.5"]],
		["the tailscale address of this host", ["100.64.0.7"]],
		["unspecified", ["0.0.0.0"]],
		["link-local", ["fe80::1"]],
		["a name", ["dns.example.com"]],
		["a newline", ["1.1.1.1\nport=1"]],
		["a comma", ["1.1.1.1,8.8.8.8"]],
		["a zone id", ["fe80::1%eth0"]],
		["twice", ["9.9.9.9", "9.9.9.9"]],
		["five", ["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "9.9.9.9"]],
	])("a hostile upstream list is refused: %s", async (_name, list) => {
		const dns = make();
		await expect(dns.updateLan(list)).rejects.toSatisfy(
			(e) => code(e) === "INVALID",
		);
		expect(readDnsSettings(db).lan.upstreams).toEqual([]);
	});

	test("a LAN address change re-renders the instance", async () => {
		const dns = make();
		await dns.setEnabled("lan", true);
		lanIp = "192.168.1.9";
		await dns.reconcile();
		expect(lanConf()).toContain("listen-address=192.168.1.9\n");
	});

	test("public wildcard: the record is made first, then the LAN instance goes off", async () => {
		const dns = make();
		await dns.setEnabled("lan", true);
		units.calls.length = 0;
		const status = await dns.setPublicWildcard(true);
		expect(wildcardCalls).toEqual(["192.168.1.5"]);
		expect(existsSync(join(dir, "lan.conf"))).toBe(false);
		expect(units.calls).toEqual([
			{ verb: "stop", unit: "neo-dns-lan.service" },
		]);
		expect(status.lan).toMatchObject({ enabled: false, active: false });
		expect(status.lan.message).toContain("public wildcard");
		expect(status.lanSettings.publicWildcard).toBe(true);
		// A reconcile does not bring the instance back while the wildcard stands.
		await dns.reconcile();
		expect(existsSync(join(dir, "lan.conf"))).toBe(false);
	});

	test("turning the wildcard off deletes the record and brings the LAN instance back if it was on", async () => {
		const dns = make();
		await dns.setEnabled("lan", true);
		await dns.setPublicWildcard(true);
		const status = await dns.setPublicWildcard(false);
		expect(wildcardCalls).toEqual(["192.168.1.5", null]);
		expect(status.lan).toMatchObject({ enabled: true, active: true });
		expect(existsSync(join(dir, "lan.conf"))).toBe(true);
	});

	test("turning the wildcard off when the LAN instance was off leaves it off", async () => {
		const dns = make();
		await dns.setPublicWildcard(true);
		await dns.setPublicWildcard(false);
		expect(existsSync(join(dir, "lan.conf"))).toBe(false);
		expect((await dns.status()).lan.enabled).toBe(false);
	});

	test("while the wildcard stands the LAN instance cannot be switched on", async () => {
		const dns = make();
		await dns.setPublicWildcard(true);
		await expect(dns.setEnabled("lan", true)).rejects.toSatisfy(
			(e) =>
				code(e) === "CONFLICT" &&
				String((e as Error).message).includes("public wildcard"),
		);
		expect(existsSync(join(dir, "lan.conf"))).toBe(false);
	});

	test("when Cloudflare refuses, nothing changes: the LAN instance keeps running", async () => {
		const dns = make();
		await dns.setEnabled("lan", true);
		wildcardFails = true;
		await expect(dns.setPublicWildcard(true)).rejects.toSatisfy(
			(e) => code(e) === "INVALID",
		);
		expect(readDnsSettings(db).lan.publicWildcard).toBe(false);
		expect((await dns.status()).lan).toMatchObject({
			enabled: true,
			active: true,
		});
		expect(existsSync(join(dir, "lan.conf"))).toBe(true);
	});

	test.each([
		["a public address", "8.8.8.8"],
		["a tailscale address", "100.64.0.7"],
	])(
		"the wildcard is refused for %s: only a private address is published",
		async (_n, ip) => {
			lanIp = ip;
			await expect(make().setPublicWildcard(true)).rejects.toSatisfy(
				(e) => code(e) === "CONFLICT",
			);
			expect(wildcardCalls).toEqual([]);
		},
	);

	test("the wildcard without a LAN address is CONFLICT", async () => {
		lanIp = null;
		await expect(make().setPublicWildcard(true)).rejects.toSatisfy(
			(e) => code(e) === "CONFLICT",
		);
		expect(wildcardCalls).toEqual([]);
	});

	test("the guide context has the zone, the LAN address and the router", async () => {
		expect(await make().guideContext()).toEqual({
			zone: ZONE,
			lanIp: "192.168.1.5",
			routerIp: "192.168.1.1",
		});
		names = null;
		routerIp = null;
		expect(await make().guideContext()).toEqual({
			zone: null,
			lanIp: "192.168.1.5",
			routerIp: null,
		});
	});
});

describe("the locked-mode configuration (the panel's name while the state volume is closed; review I5)", () => {
	let locked: string;
	beforeEach(() => {
		locked = join(mkdtempSync(join(tmpdir(), "neo-dns-locked-")), "unlock-dns");
	});
	afterEach(() => rmSync(join(locked, ".."), { recursive: true, force: true }));

	test("switching an instance on writes ts.conf there with the panel's name only, next to the real file", async () => {
		await make(locked).setEnabled("tailscale", true);
		const conf = readFileSync(join(locked, "ts.conf"), "utf8");
		expect(conf).toContain(`host-record=${PANEL},100.64.0.7\n`);
		expect(conf).not.toMatch(/^address=/m);
		expect(conf).toContain(`local=/${PANEL}/\n`);
		expect(statSync(join(locked, "ts.conf")).mode & 0o777).toBe(0o640);
		// the real one is untouched by it
		expect(readFileSync(join(dir, "ts.conf"), "utf8")).toContain(
			`address=/${ZONE}/100.64.0.7`,
		);
		// the locked file is not written for the instance that is off
		expect(existsSync(join(locked, "lan.conf"))).toBe(false);
	});

	test("the LAN instance gets lan.conf with the same upstreams as the real one", async () => {
		await make(locked).setEnabled("lan", true);
		const conf = readFileSync(join(locked, "lan.conf"), "utf8");
		const real = readFileSync(join(dir, "lan.conf"), "utf8");
		expect(conf).toContain(`host-record=${PANEL},192.168.1.5\n`);
		const servers = (t: string) =>
			t.split("\n").filter((l) => l.startsWith("server="));
		expect(servers(conf)).toEqual(servers(real));
		expect(servers(conf).length).toBeGreaterThan(0);
	});

	test("switching it off removes the locked file with the real one; no unit is touched for it", async () => {
		const dns = make(locked);
		await dns.setEnabled("tailscale", true);
		units.calls.length = 0;
		await dns.setEnabled("tailscale", false);
		expect(existsSync(join(locked, "ts.conf"))).toBe(false);
		expect(units.calls).toEqual([{ verb: "stop", unit: "neo-dns-ts.service" }]);
	});

	test("a changed address rewrites it, an unchanged reconcile does not (only when changed)", async () => {
		const dns = make(locked);
		await dns.setEnabled("tailscale", true);
		const file = join(locked, "ts.conf");
		writeFileSync(file, readFileSync(file, "utf8"));
		const before = statSync(file).mtimeMs;
		await new Promise((r) => setTimeout(r, 15));
		await dns.reconcile();
		expect(statSync(file).mtimeMs).toBe(before);
		tsIp = "100.64.0.9";
		await dns.reconcile();
		expect(readFileSync(file, "utf8")).toContain(
			`host-record=${PANEL},100.64.0.9\n`,
		);
	});

	test("turning the public wildcard on (the LAN instance off) removes lan.conf; a reconcile removes a stray file of an off instance", async () => {
		const dns = make(locked);
		await dns.setEnabled("lan", true);
		await dns.setPublicWildcard(true);
		expect(existsSync(join(locked, "lan.conf"))).toBe(false);
		mkdirp(locked);
		writeFileSync(join(locked, "ts.conf"), "stray");
		await dns.reconcile();
		expect(existsSync(join(locked, "ts.conf"))).toBe(false);
	});

	test("without the state lock (no lockedDir) nothing is written anywhere else and nothing changes", async () => {
		await make().setEnabled("tailscale", true);
		expect(existsSync(locked)).toBe(false);
	});

	test("a folder that cannot be written is logged and does not stop the real instance", async () => {
		const warns: string[] = [];
		writeFileSync(join(dir, "blocker"), "a file");
		const dns = new Dns({
			db,
			clock: () => 1_800_000_000_000,
			gateway: gateway(),
			units,
			addresses: {
				lan: async () => lanIp,
				lanCidr: async () => "192.168.1.0/24",
				tailscale: async () => tsIp,
				router: async () => routerIp,
				resolvers: async () => resolvers,
				localNetworks: async () => [],
			},
			dir,
			lockedDir: join(dir, "blocker", "unlock-dns"), // below a file: cannot be made
			log: { warn: (_o, m) => warns.push(m) },
		});
		const status = await dns.setEnabled("tailscale", true);
		expect(status.tailscale.active).toBe(true);
		expect(warns.join()).toContain(
			"locked-mode dns configuration could not be written",
		);
	});
});

function mkdirp(path: string): void {
	mkdirSync(path, { recursive: true });
}

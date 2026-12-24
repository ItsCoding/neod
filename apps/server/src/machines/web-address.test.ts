import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockCaddy,
	createMockUnits,
	type HostAddresses,
	type MockCaddy,
} from "@neo/host";
import {
	DEFAULT_LOGIN_POLICY,
	MAX_WEB_ADDRESSES,
	type Machine,
	NeoError,
	type Nic,
	type TcpUpstream,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { saveClient, storedClient } from "../app-login/clients.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { Gateway } from "../gateway/service.js";
import {
	machineUpstreamCheck,
	type WebAddressOptions,
	WebAddressService,
} from "./web-address.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const OP = "11111111-1111-4111-8111-111111111111";
const WHO = { actor: "owner", ip: "192.168.1.9" };

let dir: string;
let fake: FakeCloudflare;
let caddy: MockCaddy;
let gateways: Gateway[];
const cleanup: Array<() => void> = [];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-webaddr-test-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	caddy = createMockCaddy();
	gateways = [];
});

afterEach(async () => {
	for (const g of gateways.splice(0)) g.stop();
	for (const fn of cleanup.splice(0)) fn();
	await fake.close();
	rmSync(dir, { recursive: true, force: true });
});

const machine = (over: Partial<Machine> = {}): Machine => ({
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
	...over,
});

async function setup(list: Machine[], extra: Partial<WebAddressOptions> = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const addresses: HostAddresses = {
		lan: async () => "192.168.1.20",
		lanCidr: async () => "192.168.1.0/24",
		tailscale: async () => "100.64.0.7",
		router: async () => "192.168.1.1",
		resolvers: async () => ["192.168.1.1"],
		localNetworks: async () => [],
	};
	const gateway = new Gateway({
		db,
		clock: () => 1_800_000_000_000,
		caddy,
		units: createMockUnits(["neo-caddy.service"]),
		addresses,
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 5,
		addressPollMs: 60_000,
		ownAddresses: () => ["192.168.1.20", "192.168.122.1"],
		probe: async () => null,
		log: { warn: () => {}, error: () => {} },
	});
	gateways.push(gateway);
	gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
	await gateway.configure({ names: NAMES, token: TOKEN });
	const web = new WebAddressService({
		db,
		gateway,
		machines: () => list,
		clock: () => 1_800_000_000_000,
		...extra,
	});
	return { db, gateway, web, list, addresses };
}

const input = (over: Record<string, unknown> = {}) =>
	({
		name: "dev-vm",
		label: "dev",
		port: 3000,
		scheme: "http",
		tlsInsecure: false,
		opId: OP,
		...over,
	}) as Parameters<WebAddressService["set"]>[0];

describe("web address of a machine", () => {
	test("set creates a route owned by the machine uuid, and get/list report it", async () => {
		const m = machine();
		const { gateway, web } = await setup([m]);
		const entry = await web.set(input(), WHO);
		expect(entry).toMatchObject({
			label: "dev",
			port: 3000,
			scheme: "http",
			ip: "192.168.122.50",
			url: "https://dev.lab.example.test",
			ipMismatch: null,
		});
		expect(entry.slot).toMatch(/^[0-9a-f]{12}$/);
		expect(gateway.routes()).toMatchObject([
			{
				label: "dev",
				owner: { kind: "machine", uuid: m.id, slot: entry.slot },
				upstream: { host: "192.168.122.50", port: 3000 },
			},
		]);
		expect(web.get("dev-vm")).toEqual([entry]);
		expect(web.list()).toEqual([{ name: "dev-vm", ...entry }]);
	});

	test("an address that is stored while Caddy does not load it is in the log too", async () => {
		const { web, db } = await setup([machine()]);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(web.set(input({ auth: "neo" }), WHO)).rejects.toThrow(
			/not live yet/,
		);
		expect(db.$client.prepare("select action from audit").all()).toEqual([
			{ action: expect.stringContaining("machine.webaddress.set dev ") },
		]);
	});

	describe("several web addresses per machine", () => {
		test("two addresses with two labels and two ports are two routes; changing one by its slot keeps the other", async () => {
			const m = machine();
			const { gateway, web } = await setup([m]);
			const a = await web.set(input(), WHO);
			const b = await web.set(input({ label: "grafana", port: 3001 }), WHO);
			expect(a.slot).not.toBe(b.slot);
			expect(web.get("dev-vm").map((e) => e.label)).toEqual(["dev", "grafana"]);
			expect(gateway.routes()).toHaveLength(2);

			const moved = await web.set(input({ slot: a.slot, port: 4000 }), WHO);
			expect(moved).toMatchObject({ slot: a.slot, label: "dev", port: 4000 });
			expect(web.get("dev-vm")).toEqual([moved, b]);
			expect(web.list().map((e) => [e.name, e.label])).toEqual([
				["dev-vm", "dev"],
				["dev-vm", "grafana"],
			]);
		});

		test("another port, or the address taken away, gives a new id for its passes; another name keeps it", async () => {
			const m = machine();
			const { web, db } = await setup([m]);
			const a = await web.set(input(), WHO);
			const owner = { kind: "machine", uuid: m.id, slot: a.slot } as const;
			saveClient(db, 1, owner, {
				name: "dev",
				policy: DEFAULT_LOGIN_POLICY,
				enabled: true,
			});
			const id = () => storedClient(db, owner)?.id;
			const first = id();
			await web.set(input({ slot: a.slot, label: "code" }), WHO);
			expect(id()).toBe(first);
			await web.set(input({ slot: a.slot, label: "code", port: 4000 }), WHO);
			const second = id();
			expect(second).not.toBe(first);
			await web.remove({ name: "dev-vm", slot: a.slot, opId: OP }, WHO);
			expect(id()).not.toBe(second);
		});

		test("the addresses of a deleted machine give up the ids of their passes", async () => {
			const m = machine();
			const { web, db, gateway } = await setup([m]);
			const a = await web.set(input(), WHO);
			const owner = { kind: "machine", uuid: m.id, slot: a.slot } as const;
			saveClient(db, 1, owner, {
				name: "dev",
				policy: DEFAULT_LOGIN_POLICY,
				enabled: true,
			});
			const first = storedClient(db, owner)?.id;
			await gateway.removeOwnerRoutes("machine", m.id);
			expect(storedClient(db, owner)?.id).not.toBe(first);
		});

		test("a slot that is not the machine's is NOT_FOUND, also the slot of another machine, and nothing is created", async () => {
			const a = machine();
			const b = machine({
				name: "other",
				id: "5b1b1b8e-0000-4000-8000-000000000002",
				ip: "192.168.122.51",
			});
			const { gateway, web } = await setup([a, b]);
			const mine = await web.set(input(), WHO);
			const theirs = await web.set(
				input({ name: "other", label: "theirs" }),
				WHO,
			);
			await expect(
				web.set(input({ slot: theirs.slot, label: "x" }), WHO),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(
				web.set(input({ slot: "nosuchslot01" }), WHO),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(
				web.remove({ name: "dev-vm", slot: theirs.slot, opId: OP }, WHO),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(web.verify("dev-vm", theirs.slot)).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			expect(gateway.routes().map((r) => r.label)).toEqual(
				expect.arrayContaining(["dev", "theirs"]),
			);
			expect(web.get("dev-vm")).toEqual([mine]);
			expect(web.get("other")).toEqual([theirs]);
		});

		test("the 11th address is refused with the limit in the text; changing an existing one still works at the limit", async () => {
			const { web } = await setup([machine()]);
			const first: string[] = [];
			for (let i = 0; i < MAX_WEB_ADDRESSES; i++) {
				const e = await web.set(
					input({ label: `app${i}`, port: 3000 + i }),
					WHO,
				);
				first.push(e.slot);
			}
			await expect(
				web.set(input({ label: "one-too-many", port: 4999 }), WHO),
			).rejects.toThrow(/10/);
			expect(web.get("dev-vm")).toHaveLength(MAX_WEB_ADDRESSES);
			const changed = await web.set(
				input({ slot: first[0], label: "app0", port: 5000 }),
				WHO,
			);
			expect(changed.port).toBe(5000);
		});

		test("the same label for two addresses of one machine is a CONFLICT, also when changing one to the label of the other", async () => {
			const { web } = await setup([machine()]);
			await web.set(input(), WHO);
			const b = await web.set(input({ label: "other", port: 3001 }), WHO);
			await expect(web.set(input({ port: 3002 }), WHO)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(
				web.set(input({ slot: b.slot, label: "dev", port: 3001 }), WHO),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(web.get("dev-vm").map((e) => e.label)).toEqual(["dev", "other"]);
		});

		test("remove takes one address, keeps the others and does not touch the public names; forget takes every address and the names", async () => {
			const m = machine();
			const { db, gateway, web } = await setup([m]);
			const cleanups: string[] = [];
			web.publicNamesCleanup = async (id) => {
				cleanups.push(id);
			};
			const a = await web.set(input(), WHO);
			const b = await web.set(input({ label: "second", port: 3001 }), WHO);
			await web.remove({ name: "dev-vm", slot: a.slot, opId: OP }, WHO);
			expect(web.get("dev-vm")).toEqual([b]);
			expect(gateway.routes()).toHaveLength(1);
			expect(cleanups).toEqual([]);
			await web.set(input({ label: "third", port: 3002 }), WHO);
			await web.forget(m, WHO);
			expect(gateway.routes()).toEqual([]);
			expect(cleanups).toEqual([m.id]);
			const actions = db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action);
			expect(actions).toContain(`machine.webaddress.remove dev slot ${a.slot}`);
		});

		test("the ip mismatch is reported per address, and saving one follows the new address without moving the other", async () => {
			const m = machine();
			const { web } = await setup([m]);
			const a = await web.set(input(), WHO);
			const b = await web.set(input({ label: "second", port: 3001 }), WHO);
			m.ip = "192.168.122.77";
			expect(web.get("dev-vm").map((e) => e.ipMismatch)).toEqual([
				expect.stringContaining("192.168.122.77"),
				expect.stringContaining("192.168.122.77"),
			]);
			await web.set(input({ slot: a.slot }), WHO);
			const now = web.get("dev-vm");
			expect(now.find((e) => e.slot === a.slot)).toMatchObject({
				ip: "192.168.122.77",
				ipMismatch: null,
			});
			expect(now.find((e) => e.slot === b.slot)).toMatchObject({
				ip: "192.168.122.50",
				ipMismatch: expect.stringContaining("192.168.122.77"),
			});
		});

		test("auth is kept per address: an update without auth does not widen it", async () => {
			const { web } = await setup([machine()]);
			const a = await web.set(input({ auth: "neo" }), WHO);
			const b = await web.set(input({ label: "second", port: 3001 }), WHO);
			expect(b.auth).toBe("none");
			const moved = await web.set(input({ slot: a.slot, port: 3100 }), WHO);
			expect(moved.auth).toBe("neo");
			expect(web.get("dev-vm").find((e) => e.slot === b.slot)?.auth).toBe(
				"none",
			);
		});

		test("the set audit row names the slot", async () => {
			const { db, web } = await setup([machine()]);
			const a = await web.set(input(), WHO);
			const actions = db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action);
			expect(actions).toContain(
				`machine.webaddress.set dev http:3000 slot ${a.slot}`,
			);
		});
	});

	describe("assertMachineUpstream (shared by the web address and the public names)", () => {
		test("returns the machine's current address for a running machine and refuses a stopped one or one without an address", async () => {
			const m = machine();
			const off = machine({
				name: "off",
				state: "stopped",
				ip: "192.168.122.61",
				id: "5b1b1b8e-0000-4000-8000-000000000002",
			});
			const noip = machine({
				name: "noip",
				ip: null,
				id: "5b1b1b8e-0000-4000-8000-000000000003",
			});
			const { web } = await setup([m, off, noip]);
			expect(await web.assertMachineUpstream(m, 3000, "http", false)).toEqual({
				host: "192.168.122.50",
				overridden: null,
			});
			for (const refused of [off, noip])
				await expect(
					web.assertMachineUpstream(refused, 3000, "http", false),
				).rejects.toMatchObject({ code: "CONFLICT" });
		});

		test("the policies of the gateway apply: a Docker network address and a public address are refused", async () => {
			const m = machine({ ip: "172.30.0.5" });
			const { gateway, web } = await setup([m]);
			gateway.registerUpstreamPolicy("machine", (u) => {
				if ((u as TcpUpstream).host.startsWith("172.30.")) {
					throw new NeoError("INVALID", "inside the Docker networks");
				}
			});
			await expect(
				web.assertMachineUpstream(m, 3000, "http", false),
			).rejects.toMatchObject({ code: "INVALID" });
			const pub = machine({ ip: "8.8.8.8" });
			await expect(
				web.assertMachineUpstream(pub, 3000, "http", false),
			).rejects.toMatchObject({ code: "INVALID" });
		});
	});

	test("a stopped machine, or one with no address, is a CONFLICT and no route is made", async () => {
		const { gateway, web } = await setup([
			machine({ name: "off", state: "stopped" }),
			machine({
				name: "noip",
				ip: null,
				id: "5b1b1b8e-0000-4000-8000-000000000002",
			}),
		]);
		await expect(web.set(input({ name: "off" }), WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(web.set(input({ name: "noip" }), WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(gateway.routes()).toEqual([]);
	});

	test("an unknown machine is NOT_FOUND", async () => {
		const { web } = await setup([]);
		await expect(web.set(input(), WHO)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("an address of this host, or a public or Tailscale one, is refused", async () => {
		for (const ip of [
			"192.168.122.1",
			"192.168.1.20",
			"127.0.0.1",
			"100.64.0.9",
			"8.8.8.8",
		]) {
			const { gateway, web } = await setup([machine({ ip })]);
			await expect(web.set(input(), WHO), ip).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(gateway.routes(), ip).toEqual([]);
			await Promise.all(gateways.splice(0).map((g) => g.stop()));
		}
	});

	describe("an address the guest reports that cannot be its own", () => {
		const hostAddresses: HostAddresses = {
			lan: async () => "192.168.1.20",
			lanCidr: async () => "192.168.1.0/24",
			tailscale: async () => "100.64.0.7",
			router: async () => "192.168.1.1",
			resolvers: async () => ["192.168.1.1", "192.168.1.53"],
			localNetworks: async () => [],
		};
		const nic = (source: Nic["source"]): Nic => ({
			mac: "52:54:00:00:00:01",
			model: "virtio",
			source,
			hostDevice: null,
		});
		const bridge = { kind: "bridge", bridge: "br0" } as const;
		const nat = { kind: "nat" } as const;
		const refused = async (
			ip: string,
			nics: Nic[] = [],
			others: Machine[] = [],
		) => {
			const { gateway, web } = await setup([machine({ ip }), ...others], {
				addresses: hostAddresses,
				nics: async () => nics,
			});
			await expect(web.set(input(), WHO), ip).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(gateway.routes(), ip).toEqual([]);
		};

		test.each([
			["the router", "192.168.1.1"],
			["a nameserver", "192.168.1.53"],
			["this host", "192.168.1.20"],
		])("%s is refused", async (_name, ip) => {
			await refused(ip);
		});

		test("an address another machine reports is refused", async () => {
			await refused(
				"192.168.122.60",
				[],
				[
					machine({
						name: "twin",
						id: "5b1b1b8e-0000-4000-8000-000000000009",
						ip: "192.168.122.60",
					}),
				],
			);
		});

		test("a machine on the LAN bridge must be inside the LAN, one on NAT must not", async () => {
			await refused("10.0.0.5", [nic(bridge)]);
			await refused("192.168.1.77", [nic(nat)]);
			for (const [ip, nics] of [
				["192.168.1.77", [nic(bridge)]],
				["192.168.122.77", [nic(nat)]],
				// mixed or foreign cards: the network cannot be decided, so only the other rules apply
				["192.168.122.77", [nic(nat), nic(bridge)]],
				["10.0.0.5", [nic({ kind: "other", description: "ovs" })]],
			] as const) {
				const { gateway, web } = await setup([machine({ ip })], {
					addresses: hostAddresses,
					nics: async () => [...nics],
				});
				await web.set(input(), WHO);
				expect(gateway.routes(), ip).toHaveLength(1);
				await Promise.all(gateways.splice(0).map((g) => g.stop()));
			}
		});

		test("a machine on another bridge than br0 is not refused for being outside the LAN", async () => {
			// n-1: a VLAN or isolated bridge has its own subnet; the LAN rule is about br0 only
			for (const source of [
				{ kind: "bridge", bridge: "br20" },
				{ kind: "bridge", bridge: "virbr1" },
			] as const) {
				const { gateway, web } = await setup(
					[machine({ ip: "192.168.20.15" })],
					{ addresses: hostAddresses, nics: async () => [nic(source)] },
				);
				await web.set(input(), WHO);
				expect(gateway.routes(), source.bridge).toHaveLength(1);
				await Promise.all(gateways.splice(0).map((g) => g.stop()));
			}
		});

		describe("the router or a nameserver that the machine really is (n-2)", () => {
			const acknowledged = (over: Record<string, unknown> = {}) =>
				input({ acknowledgeInfrastructure: true, ...over });

			test("is refused with the way out, and let through with the owner's acknowledgement, which is audited", async () => {
				for (const [ip, what] of [
					["192.168.1.53", "a DNS server of this host"],
					["192.168.1.1", "your router"],
				] as const) {
					const { db, gateway, web } = await setup([machine({ ip })], {
						addresses: hostAddresses,
						nics: async () => [nic(bridge)],
					});
					await expect(web.set(input(), WHO), ip).rejects.toThrow(
						/Pi-hole, AdGuard Home, OPNsense/,
					);
					expect(gateway.routes(), ip).toEqual([]);
					const entry = await web.set(acknowledged(), WHO);
					expect(entry.ip).toBe(ip);
					expect(gateway.routes(), ip).toHaveLength(1);
					const rows = db
						.select()
						.from(audit)
						.all()
						.filter((r) => r.action.startsWith("machine.webaddress.set"));
					expect(rows.at(-1)?.action, ip).toContain(
						`acknowledged by the owner: ${ip} is ${what}`,
					);
					await Promise.all(gateways.splice(0).map((g) => g.stop()));
				}
			});

			test("an address of this host cannot be acknowledged away", async () => {
				for (const ip of ["192.168.1.20", "100.64.0.7"]) {
					const { gateway, web } = await setup([machine({ ip })], {
						addresses: hostAddresses,
						nics: async () => [],
					});
					await expect(web.set(acknowledged(), WHO), ip).rejects.toMatchObject({
						code: "CONFLICT",
					});
					expect(gateway.routes(), ip).toEqual([]);
					await Promise.all(gateways.splice(0).map((g) => g.stop()));
				}
			});

			test("the acknowledgement does not lift the other rules and leaves no trace when it was not needed", async () => {
				const { db, web } = await setup([machine({ ip: "192.168.1.77" })], {
					addresses: hostAddresses,
					nics: async () => [nic(bridge)],
				});
				await web.set(acknowledged(), WHO);
				const rows = db.select().from(audit).all();
				expect(rows.map((r) => r.action).join("\n")).not.toContain(
					"acknowledged",
				);
				await Promise.all(gateways.splice(0).map((g) => g.stop()));
				const outside = await setup([machine({ ip: "10.0.0.5" })], {
					addresses: hostAddresses,
					nics: async () => [nic(bridge)],
				});
				await expect(
					outside.web.set(acknowledged(), WHO),
				).rejects.toMatchObject({ code: "CONFLICT" });
			});
		});

		test("a source of the check that fails is logged and its part is skipped (n-5)", async () => {
			const warnings: string[] = [];
			const { web } = await setup([machine({ ip: "192.168.1.77" })], {
				addresses: {
					...hostAddresses,
					tailscale: async () => {
						throw new Error("tailscaled is down");
					},
				},
				nics: async () => {
					throw new Error("libvirt down");
				},
				log: { warn: (_o, m) => warnings.push(m) },
			});
			await web.set(input(), WHO);
			expect(warnings).toEqual([
				"web address check skipped: the Tailscale address could not be read",
				"web address check skipped: the network cards of the machine could not be read",
			]);
		});

		test("when the cards cannot be read the other rules still apply and a normal address is saved", async () => {
			const { web } = await setup([machine()], {
				addresses: hostAddresses,
				nics: async () => {
					throw new Error("libvirt down");
				},
			});
			await web.set(input(), WHO);
		});
	});

	test("a label taken by another owner is a CONFLICT; an address can be saved again with its slot", async () => {
		const a = machine();
		const b = machine({
			name: "other",
			id: "5b1b1b8e-0000-4000-8000-000000000002",
			ip: "192.168.122.51",
		});
		const { web } = await setup([a, b]);
		const first = await web.set(input(), WHO);
		await expect(web.set(input({ name: "other" }), WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const again = await web.set(input({ slot: first.slot, port: 8080 }), WHO);
		expect(again).toMatchObject({ slot: first.slot, port: 8080 });
	});

	test("hostile labels never reach Caddy's configuration", async () => {
		const { web } = await setup([machine()]);
		const before = caddy.loads.length;
		for (const label of [
			"{file./etc/passwd}",
			"a.b",
			"neo",
			"Dev",
			"xn--x",
			"",
		]) {
			await expect(web.set(input({ label }), WHO), label).rejects.toMatchObject(
				{ code: "INVALID" },
			);
		}
		expect(caddy.loads.length).toBe(before);
		expect(JSON.stringify(caddy.loads.map((l) => l.config))).not.toContain(
			"passwd",
		);
	});

	test("https with the certificate check off is kept; plain http with it off is refused", async () => {
		const { web } = await setup([machine()]);
		const ok = await web.set(
			input({ scheme: "https", port: 8443, tlsInsecure: true }),
			WHO,
		);
		expect(ok).toMatchObject({ scheme: "https", tlsInsecure: true });
		await expect(
			web.set(input({ scheme: "http", tlsInsecure: true }), WHO),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a new address of the machine is reported but the route is not re-pointed", async () => {
		const m = machine();
		const { gateway, web } = await setup([m]);
		await web.set(input(), WHO);
		m.ip = "192.168.122.77";
		const entry = web.get("dev-vm")[0];
		expect(entry?.ip).toBe("192.168.122.50");
		expect(entry?.ipMismatch).toContain("192.168.122.77");
		expect(
			(gateway.routes()[0]?.upstream as TcpUpstream | undefined)?.host,
		).toBe("192.168.122.50");
		// saving again follows it
		const saved = await web.set(input({ slot: entry?.slot }), WHO);
		expect(saved).toMatchObject({ ip: "192.168.122.77", ipMismatch: null });
	});

	test("a rename keeps the web address (the route belongs to the uuid)", async () => {
		const m = machine();
		const { web } = await setup([m]);
		await web.set(input(), WHO);
		m.name = "renamed";
		expect(web.get("renamed")[0]?.label).toBe("dev");
		expect(web.list().map((e) => e.name)).toEqual(["renamed"]);
	});

	test("remove and forget delete the route; both are written to the audit trail", async () => {
		const m = machine();
		const { db, gateway, web } = await setup([m]);
		const first = await web.set(input(), WHO);
		await web.remove({ name: "dev-vm", slot: first.slot, opId: OP }, WHO);
		expect(gateway.routes()).toEqual([]);
		expect(web.get("dev-vm")).toEqual([]);
		const second = await web.set(input(), WHO);
		await web.forget(m, WHO);
		expect(gateway.routes()).toEqual([]);
		const actions = db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
		expect(actions).toEqual(
			expect.arrayContaining([
				`machine.webaddress.set dev http:3000 slot ${second.slot}`,
				`machine.webaddress.remove dev slot ${first.slot}`,
				"machine.webaddress.remove (machine deleted)",
			]),
		);
	});

	describe("the public names of the machine (VM publishing)", () => {
		test("forget takes every route off first, then runs the cleanup (the tunnel drops the name at once)", async () => {
			const m = machine();
			const { gateway, web } = await setup([m]);
			const seen: Array<{ id: string; routes: number }> = [];
			web.publicNamesCleanup = async (id) => {
				seen.push({ id, routes: gateway.routes().length });
			};
			await web.set(input(), WHO);
			await web.set(input({ label: "second", port: 3001 }), WHO);
			await web.forget(m, WHO);
			expect(seen).toEqual([{ id: m.id, routes: 0 }]);
			expect(gateway.routes()).toEqual([]);
		});

		test("a cleanup that fails does not keep the machine's web addresses, and is audited", async () => {
			const m = machine();
			const { db, gateway, web } = await setup([m]);
			web.publicNamesCleanup = async () => {
				throw new Error("Cloudflare is down");
			};
			await web.set(input(), WHO);
			await web.forget(m, WHO);
			expect(gateway.routes()).toEqual([]);
			const rows = db.select().from(audit).all();
			expect(
				rows.filter((r) =>
					r.action.startsWith("machine.webaddress.public-names-failed"),
				),
			).toHaveLength(1);
			expect(JSON.stringify(rows)).not.toContain("Cloudflare is down");
		});

		test("forget whose route removal fails still runs the public-names cleanup, and the failure is audited without its text (final review F4)", async () => {
			const m = machine();
			const { db, gateway, web } = await setup([m]);
			let calls = 0;
			web.publicNamesCleanup = async () => {
				calls++;
			};
			await web.set(input(), WHO);
			vi.spyOn(gateway, "removeOwnerRoutes").mockRejectedValue(
				new Error("caddy refused the load"),
			);
			await web.forget(m, WHO);
			expect(calls).toBe(1);
			const rows = db.select().from(audit).all();
			expect(
				rows.filter((r) =>
					r.action.startsWith("machine.webaddress.routes-failed"),
				),
			).toHaveLength(1);
			expect(JSON.stringify(rows)).not.toContain("caddy refused the load");
		});

		test("the cleanup also runs when the machine has no route (names left behind by an earlier failure)", async () => {
			const m = machine();
			const { web } = await setup([m]);
			let calls = 0;
			web.publicNamesCleanup = async () => {
				calls++;
			};
			await web.forget(m, WHO);
			expect(calls).toBe(1);
		});

		test("removing one web address does not run the cleanup: the public names own their target", async () => {
			const m = machine();
			const { web } = await setup([m]);
			let calls = 0;
			web.publicNamesCleanup = async () => {
				calls++;
			};
			const a = await web.set(input(), WHO);
			await web.remove({ name: "dev-vm", slot: a.slot, opId: OP }, WHO);
			expect(calls).toBe(0);
		});
	});

	test("verify without a web address is NOT_FOUND", async () => {
		const { web } = await setup([machine()]);
		await expect(web.verify("dev-vm", "abcdef012345")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

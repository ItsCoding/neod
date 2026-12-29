import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
	type HostAddresses,
} from "@neo/host";
import { type Machine, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { writeAudit } from "../auth/audit.js";
import { CloudflareService } from "../cloudflare/service.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPublic, audit, publicHostname } from "../db/schema.js";
import { Gateway } from "../gateway/service.js";
import {
	machineUpstreamCheck,
	WebAddressService,
} from "../machines/web-address.js";
import { machineNoDockerPolicy } from "../publishing/routes.js";
import { SecretStore } from "../secrets/store.js";
import { appRouter } from "./index.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";
const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const OTHER = "7c2a1d3f-4e6b-4a7c-8b1f-2d3e4f5a6b72";
const OP = "11111111-1111-4111-8111-111111111111";
const NOW = 1_800_000_000_000;

let dir: string;
let fake: FakeCloudflare;
let gateway: Gateway;
let db: ReturnType<typeof openDb>;
let cloudflare: CloudflareService;
let web: WebAddressService;
let features: string[];
let csrfOk: boolean;
let machines: Machine[];
let errors: unknown[];
let deleted: string[];
/** The router of the host the checks of a machine's address look at. */
let routerIp: string;

const machine = (over: Partial<Machine>): Machine =>
	({ state: "running", ip: "192.168.122.41", ...over }) as Machine;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-machine-publishing-"));
	fake = await startFakeCloudflare({
		zones: [BASE],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	gateway = new Gateway({
		db,
		clock: () => NOW,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => null,
	});
	gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
	// what Publishing registers: a machine can never point into the Docker networks
	gateway.registerUpstreamPolicy(
		"machine",
		machineNoDockerPolicy("172.30.0.0/16", "172.29.0.0/16"),
	);
	await gateway.configure({ names: { base: BASE, sub: "lab" }, token: TOKEN });
	features = ["machines", "gateway", "machines.web-address", "docker"];
	csrfOk = true;
	errors = [];
	deleted = [];
	routerIp = "192.168.1.1";
	machines = [
		machine({ id: UUID, name: "ha" }),
		machine({ id: OTHER, name: "other", ip: "192.168.122.42" }),
	];
	web = new WebAddressService({
		db,
		gateway,
		machines: () => machines,
		clock: () => NOW,
		addresses: {
			lan: async () => "192.168.1.20",
			lanCidr: async () => "192.168.1.0/24",
			tailscale: async () => null,
			router: async () => routerIp,
			resolvers: async () => [routerIp],
			localNetworks: async () => [],
		} satisfies HostAddresses,
	});
	cloudflare = new CloudflareService({
		db,
		secrets: new SecretStore(db, randomBytes(32), () => NOW),
		clock: () => NOW,
		gateway: { names: () => gateway.names() },
		refreshTunnel: async () => {},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: {
			byName: (n) => (n === "blog" ? { id: "stack000001a", name: n } : null),
			byId: (i) => (i === "stack000001a" ? { id: i, name: "blog" } : null),
			list: () => [],
		},
		machines: {
			byName: (n) => machines.find((m) => m.name === n),
			byId: (i) => machines.find((m) => m.id === i),
			loaded: () => true,
			assertUpstream: async (id, port, scheme, acknowledged) => {
				const found = machines.find((m) => m.id === id);
				if (!found)
					throw new NeoError("NOT_FOUND", "That machine does not exist");
				return web.assertMachineUpstream(found, port, scheme, acknowledged);
			},
		},
		sleep: async () => {},
		audit: (action, target) =>
			writeAudit(db, NOW, { action, ...(target ? { target } : {}) }),
		onError: (e) => errors.push(e),
	});
	web.publicNamesCleanup = (id) => cloudflare.removeMachineHostnames(id);
	await cloudflare.setToken(TOKEN);
	await cloudflare.accessDefaults({
		teamDomain: fake.team,
		sessionDuration: "24h",
		defaultEmails: ["owner@example.test"],
	});
	await cloudflare.createTunnel("neo-host");
});
afterEach(async () => {
	cloudflare.stop();
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

function context(): Context {
	const list = () => machines;
	return {
		session: { id: "s1", ownerId: "owner" },
		ip: "10.0.0.9",
		network: "lan",
		peer: "192.168.1.20",
		origin: "http://192.168.1.5:8080",
		services: {
			gateway,
			machines: {
				list,
				record: () => {},
				originals: { get: () => null },
				places: { readyFor: async () => {} },
				driver: {
					get: async () => null,
					deleteMachine: async (n: string) => void deleted.push(n),
				},
				run: async (
					_n: string,
					_op: string,
					_id: string,
					fn: () => Promise<void>,
				) => fn(),
			},
			webAddress: features.includes("machines.web-address") ? web : undefined,
			cloudflare: features.includes("docker") ? cloudflare : undefined,
		},
		deps: {
			db,
			clock: () => NOW,
			config: { features },
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	} as unknown as Context;
}

const caller = () => appRouter.createCaller(context());
const SET = {
	name: "ha",
	label: "ha",
	port: 8123,
	scheme: "http" as const,
	tlsInsecure: false,
	opId: OP,
};
const TARGET = { port: 8123, scheme: "http" as const, tlsInsecure: false };
const ADD = {
	machine: "ha",
	label: "ha",
	zone: BASE,
	access: { mode: "access" as const, emails: ["owner@example.test"] },
	target: TARGET,
};
const actions = () => db.select().from(audit).all();
const auditOf = (prefix: string) =>
	actions().filter((r) => r.action.startsWith(prefix));

/** The DNS records neo made for public names (the gateway makes records of its own for the internal names). */
const tunnelRecords = () =>
	fake.created.filter((r) => r.content.endsWith(".cfargotunnel.com"));

/** A stack's name, as the stack publishing writes it (the router test only needs the row). */
function stackName(id = "stackhost001") {
	db.insert(publicHostname)
		.values({
			id,
			stackId: "stack000001a",
			kind: "stack",
			hostname: `blog.${BASE}`,
			zone: BASE,
			service: "web",
			port: 8080,
			access: { mode: "public" },
			createdAt: NOW,
		})
		.run();
	return id;
}

describe("machines.hostnames", () => {
	test("add needs a CSRF token, and creates nothing without it", async () => {
		csrfOk = false;
		await expect(caller().machines.hostnames.add(ADD)).rejects.toBeDefined();
		expect(tunnelRecords()).toEqual([]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(auditOf("machine.publishing")).toEqual([]);
	});

	test("update, takeOver, remove, test and list need only a session", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		await expect(
			caller().machines.hostnames.list({ name: "ha" }),
		).resolves.toHaveLength(1);
		await expect(
			caller().machines.hostnames.remove({ id: added?.id ?? "" }),
		).resolves.toEqual([]);
	});

	test("removing a name that tells the app is the owner's step, never a token's or the Assistant's", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		const id = added?.id ?? "";
		db.insert(appPublic).values({ hostnameId: id, tellApp: true }).run();
		let confirmed = false;
		const asked = (over: object = {}) => {
			const ctx = { ...context(), ...over };
			Object.assign(ctx.deps.auth, {
				consumeCritical: () => {
					if (!confirmed) throw new NeoError("FORBIDDEN", "confirm first");
					confirmed = false;
				},
			});
			return appRouter.createCaller(ctx).machines.hostnames;
		};
		await expect(asked().remove({ id })).rejects.toThrow(/widen: true/);
		await expect(asked().remove({ id, widen: true })).rejects.toThrow(
			/confirm first/,
		);
		confirmed = true;
		for (const over of [{ apiToken: {} }, { assistant: {} }])
			await expect(asked(over).remove({ id, widen: true })).rejects.toThrow();
		expect(confirmed).toBe(true);
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		await asked().remove({ id, widen: true });
		expect(confirmed).toBe(false);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("a name that tells the app is listed with the audience of its passes, another is not", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		const id = added?.id ?? "";
		const list = () => caller().machines.hostnames.list({ name: "ha" });
		expect((await list())[0]).not.toHaveProperty("clientId");
		db.insert(appPublic)
			.values({ hostnameId: id, tellApp: true, passAudience: "a".repeat(32) })
			.run();
		expect((await list())[0]).toMatchObject({
			tellApp: true,
			clientId: "a".repeat(32),
		});
	});

	test("add needs no web address: the name is saved with its own target, pinned to the machine's address", async () => {
		const names = await caller().machines.hostnames.add(ADD);
		expect(names).toHaveLength(1);
		expect(names[0]).toMatchObject({
			hostname: `ha.${BASE}`,
			machine: "ha",
			stack: null,
			dns: "ok",
			access: { mode: "access" },
			target: { host: "192.168.122.41", ...TARGET },
		});
		expect(gateway.routes()).toEqual([]);
		expect(db.select().from(publicHostname).all()).toMatchObject([
			{
				kind: "machine",
				machineId: UUID,
				machineHost: "192.168.122.41",
				port: 8123,
				machineScheme: "http",
				machineTlsInsecure: false,
			},
		]);
	});

	test("a stopped machine, or one without an address, is refused (Start it first) and creates nothing", async () => {
		const m = machines[0];
		if (m) m.state = "stopped";
		await expect(caller().machines.hostnames.add(ADD)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Start ha first",
		});
		if (m) {
			m.state = "running";
			m.ip = null;
		}
		await expect(caller().machines.hostnames.add(ADD)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(tunnelRecords()).toEqual([]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("two names of one machine with different ports have two rows with their own targets", async () => {
		await caller().machines.hostnames.add(ADD);
		const names = await caller().machines.hostnames.add({
			...ADD,
			label: "grafana",
			access: { mode: "public" },
			target: { port: 3000, scheme: "https", tlsInsecure: true },
		});
		expect(names.map((n) => [n.hostname, n.target])).toEqual([
			[`ha.${BASE}`, { host: "192.168.122.41", ...TARGET }],
			[
				`grafana.${BASE}`,
				{
					host: "192.168.122.41",
					port: 3000,
					scheme: "https",
					tlsInsecure: true,
				},
			],
		]);
	});

	test("an address that is not private, or is inside the Docker networks, is refused and creates nothing", async () => {
		const m = machines[0];
		for (const ip of ["8.8.8.8", "100.64.0.9", "172.30.0.5", "172.29.0.7"]) {
			if (m) m.ip = ip;
			await expect(
				caller().machines.hostnames.add(ADD),
				ip,
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(tunnelRecords()).toEqual([]);
		expect(fake.apps.size).toBe(0);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("a machine that reports the router's address needs the acknowledgement for each save, which is audited", async () => {
		const m = machines[0];
		if (m) m.ip = routerIp;
		await expect(caller().machines.hostnames.add(ADD)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("your router"),
		});
		expect(db.select().from(publicHostname).all()).toEqual([]);
		const names = await caller().machines.hostnames.add({
			...ADD,
			acknowledgeInfrastructure: true,
		});
		expect(names[0]?.target?.host).toBe(routerIp);
		const ackRows = () =>
			actions().filter((r) =>
				r.action.startsWith("cloudflare.hostname.acknowledged-infrastructure"),
			);
		expect(ackRows()).toHaveLength(1);
		// saving again without it is refused: the acknowledgement is per save
		const id = names[0]?.id ?? "";
		await expect(
			caller().machines.hostnames.update({ id, target: TARGET }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await caller().machines.hostnames.update({
			id,
			target: TARGET,
			acknowledgeInfrastructure: true,
		});
		expect(ackRows()).toHaveLength(2);
	});

	test("a machine that reports another address is not followed; saving the target again pins the new one, and an unsafe new address is refused", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		const id = added?.id ?? "";
		const m = machines[0];
		if (m) m.ip = "192.168.122.77";
		// listing, or an update without a target, keeps the pinned address
		expect(
			(await caller().machines.hostnames.list({ name: "ha" }))[0]?.target?.host,
		).toBe("192.168.122.41");
		const kept = await caller().machines.hostnames.update({
			id,
			enabled: true,
		});
		expect(kept[0]?.target?.host).toBe("192.168.122.41");
		// "save again to follow the new address"
		const moved = await caller().machines.hostnames.update({
			id,
			target: TARGET,
		});
		expect(moved[0]?.target).toEqual({ host: "192.168.122.77", ...TARGET });
		// a new address that fails the checks changes nothing
		if (m) m.ip = "8.8.8.8";
		await expect(
			caller().machines.hostnames.update({
				id,
				target: { ...TARGET, port: 9000 },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			(await caller().machines.hostnames.list({ name: "ha" }))[0]?.target,
		).toEqual({ host: "192.168.122.77", ...TARGET });
	});

	test("a hostile or malformed input is refused by the schema before any service runs", async () => {
		for (const bad of [
			{ ...ADD, label: "a.b" },
			{ ...ADD, label: "neo/../x" },
			{ ...ADD, machine: "" },
			{ ...ADD, zone: "x y" },
			{ ...ADD, access: { mode: "access" as const, emails: [] } },
		])
			await expect(caller().machines.hostnames.add(bad)).rejects.toBeDefined();
		expect(tunnelRecords()).toEqual([]);
		expect(fake.apps.size).toBe(0);
	});

	test("a stack hostname id given to machines.hostnames.update, remove, takeOver or test is NOT_FOUND", async () => {
		const id = stackName();
		for (const call of [
			() => caller().machines.hostnames.update({ id, enabled: false }),
			() => caller().machines.hostnames.remove({ id }),
			() => caller().machines.hostnames.takeOver({ id }),
			() => caller().machines.hostnames.test({ id }),
		])
			await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			caller().machines.hostnames.remove({ id: "does-not-exist" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		expect(auditOf("machine.publishing")).toEqual([]);
	});

	test("and a machine's hostname id given to the stack procedures is NOT_FOUND", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		const id = added?.id ?? "";
		for (const call of [
			() => caller().stacks.publishing.hostnames.update({ id, enabled: false }),
			() => caller().stacks.publishing.hostnames.remove({ id }),
			() => caller().stacks.publishing.hostnames.takeOver({ id }),
			() => caller().stacks.publishing.hostnames.test({ id }),
		])
			await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		expect(db.select().from(publicHostname).all()[0]?.enabled).toBe(true);
	});

	test("a machine's name is not editable with a service or port", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		await expect(
			caller().machines.hostnames.update({ id: added?.id ?? "", port: 80 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("each mutation writes an audit row", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		const id = added?.id ?? "";
		await caller().machines.hostnames.update({ id, enabled: false });
		await caller()
			.machines.hostnames.takeOver({ id })
			.catch(() => undefined);
		await caller().machines.hostnames.remove({ id });
		const rows = auditOf("machine.publishing");
		expect(rows.map((r) => r.action)).toEqual([
			"machine.publishing.hostname-add",
			"machine.publishing.hostname-update",
			"machine.publishing.hostname-remove",
		]);
		expect(rows.every((r) => r.target === `ha.${BASE}`)).toBe(true);
		expect(rows.every((r) => r.actor === "owner" && r.ip === "10.0.0.9")).toBe(
			true,
		);
	});

	test("takeOver of a foreign record is audited as hostname-takeover", async () => {
		const zoneId = fake.zones.get(BASE) as string;
		fake.records.set(zoneId, [
			{
				id: "cd".repeat(8),
				type: "CNAME",
				name: `ha.${BASE}`,
				content: "old.example.net",
			},
		]);
		const [added] = await caller().machines.hostnames.add(ADD);
		expect(added?.dns).toBe("conflict");
		const names = await caller().machines.hostnames.takeOver({
			id: added?.id ?? "",
		});
		expect(names[0]?.dns).toBe("ok");
		expect(auditOf("machine.publishing").map((r) => r.action)).toContain(
			"machine.publishing.hostname-takeover",
		);
	});

	test("list returns only the machine's names", async () => {
		await caller().machines.webAddress.set({
			...SET,
			name: "other",
			label: "other",
		});
		await caller().machines.hostnames.add(ADD);
		await caller().machines.hostnames.add({
			...ADD,
			machine: "other",
			label: "other",
			access: { mode: "public" },
		});
		stackName();
		const mine = await caller().machines.hostnames.list({ name: "ha" });
		expect(mine.map((h) => h.hostname)).toEqual([`ha.${BASE}`]);
		const theirs = await caller().machines.hostnames.list({ name: "other" });
		expect(theirs.map((h) => h.hostname)).toEqual([`other.${BASE}`]);
		await expect(
			caller().machines.hostnames.list({ name: "ghost" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("test() asks the public URL of the machine's name", async () => {
		const [added] = await caller().machines.hostnames.add(ADD);
		const result = await caller().machines.hostnames.test({
			id: added?.id ?? "",
		});
		expect(result).toHaveProperty("ok");
	});

	test("the feature off, or Cloudflare publishing not available: every call is refused", async () => {
		features = ["machines", "gateway"];
		await expect(
			caller().machines.hostnames.list({ name: "ha" }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		await expect(caller().machines.hostnames.add(ADD)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		features = ["machines", "gateway", "machines.web-address"];
		await expect(
			caller().machines.hostnames.list({ name: "ha" }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(tunnelRecords()).toEqual([]);
	});

	test("removing a web address keeps the machine's public names (they own their target); deleting the machine removes them all", async () => {
		const address = await caller().machines.webAddress.set(SET);
		await caller().machines.hostnames.add(ADD);
		await caller().machines.webAddress.remove({
			name: "ha",
			slot: address.slot,
			opId: OP,
		});
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		expect(errors).toEqual([]);

		await caller().machines.hostnames.add({
			...ADD,
			label: "ha2",
			access: { mode: "public" },
		});
		await caller().machines.delete({ name: "ha", deleteDisks: true, opId: OP });
		expect(deleted).toEqual(["ha"]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(gateway.routes()).toEqual([]);
		expect(errors).toEqual([]);
	});
});

describe("cloudflare.removeOrphanHostname", () => {
	const orphan = async () => {
		await caller().machines.hostnames.add(ADD);
		// the machine was deleted outside neo (virsh undefine): the row stays, enabled
		machines = machines.filter((m) => m.id !== UUID);
		const listed = await caller().cloudflare.hostnames();
		expect(listed).toMatchObject([
			{ hostname: `ha.${BASE}`, machine: null, stack: null, orphan: true },
		]);
		return listed[0]?.id ?? "";
	};

	test("needs a CSRF token, and removes nothing without it", async () => {
		const id = await orphan();
		csrfOk = false;
		await expect(
			caller().cloudflare.removeOrphanHostname({ id }),
		).rejects.toBeDefined();
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		expect(fake.apps.size).toBe(1);
		expect(auditOf("cloudflare.hostname.remove-orphan")).toEqual([]);
	});

	test("removes the name in Cloudflare too and writes an audit row with the owner and the address", async () => {
		const id = await orphan();
		await caller().cloudflare.removeOrphanHostname({ id });
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(fake.apps.size).toBe(0);
		expect(await caller().cloudflare.hostnames()).toEqual([]);
		const rows = auditOf("cloudflare.hostname.remove-orphan");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			target: `ha.${BASE}`,
			actor: "owner",
			ip: "10.0.0.9",
		});
	});

	test("refuses a name whose machine exists and a stack name", async () => {
		await caller().machines.webAddress.set(SET);
		const [added] = await caller().machines.hostnames.add(ADD);
		const stackId = stackName();
		await expect(
			caller().cloudflare.removeOrphanHostname({ id: added?.id ?? "" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().cloudflare.removeOrphanHostname({ id: stackId }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(db.select().from(publicHostname).all()).toHaveLength(2);
		expect(auditOf("cloudflare.hostname.remove-orphan")).toEqual([]);
	});
});

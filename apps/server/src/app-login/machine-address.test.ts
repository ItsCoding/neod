import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockCaddy,
	createMockUnits,
	type HostAddresses,
} from "@neo/host";
import { DEFAULT_LOGIN_POLICY, type Machine } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { publicHostname } from "../db/schema.js";
import { Gateway } from "../gateway/service.js";
import {
	machineUpstreamCheck,
	WebAddressService,
} from "../machines/web-address.js";
import { saveClient, storedClient } from "./clients.js";

// What sign-in to apps asks of the web addresses of a virtual machine.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const OP = "11111111-1111-4111-8111-111111111111";
const WHO = { actor: "owner", ip: "192.168.1.9" };
const MACHINE = {
	id: "5b1b1b8e-0000-4000-8000-000000000001",
	name: "dev-vm",
	state: "running",
	ip: "192.168.122.50",
} as Machine;

let dir: string;
let fake: FakeCloudflare;
let gateway: Gateway;
let web: WebAddressService;
let db: ReturnType<typeof openDb>;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-machine-address-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	const addresses: HostAddresses = {
		lan: async () => "192.168.1.20",
		lanCidr: async () => "192.168.1.0/24",
		tailscale: async () => null,
		router: async () => "192.168.1.1",
		resolvers: async () => ["192.168.1.1"],
		localNetworks: async () => [],
	};
	gateway = new Gateway({
		db,
		clock: () => 1_800_000_000_000,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses,
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		addressPollMs: 60_000,
		ownAddresses: () => ["192.168.1.20", "192.168.122.1"],
		probe: async () => ({
			issuer: "Test CA",
			notAfter: 1_900_000_000_000,
			sans: ["*.lab.example.test"],
		}),
		appLoginSocket: "/run/neo/app-login.sock",
		log: { warn: () => {}, error: () => {} },
	});
	gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
	await gateway.configure({ names: NAMES, token: TOKEN });
	web = new WebAddressService({
		db,
		gateway,
		machines: () => [MACHINE],
		clock: () => 1_800_000_000_000,
	});
});
afterEach(async () => {
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const address = (over: Record<string, unknown> = {}) => ({
	name: MACHINE.name,
	label: "dev",
	port: 3000,
	scheme: "http" as const,
	tlsInsecure: false,
	opId: OP,
	...over,
});

/** The address has rules of sign-in, so it has an id for its passes. */
function ruled(slot: string) {
	const owner = { kind: "machine", uuid: MACHINE.id, slot } as const;
	saveClient(db, 1, owner, {
		name: "dev",
		policy: DEFAULT_LOGIN_POLICY,
		enabled: true,
	});
	return { owner, id: () => storedClient(db, owner)?.id };
}

describe("the web address of a machine and sign-in to apps", () => {
	test("another port, or the address taken away, gives a new id for its passes; another name keeps it", async () => {
		const a = await web.set(address(), WHO);
		const { id } = ruled(a.slot);
		const first = id();
		await web.set(address({ slot: a.slot, label: "code" }), WHO);
		expect(id()).toBe(first);
		await web.set(address({ slot: a.slot, label: "code", port: 4000 }), WHO);
		const second = id();
		expect(second).not.toBe(first);
		await web.remove({ name: MACHINE.name, slot: a.slot, opId: OP }, WHO);
		expect(id()).not.toBe(second);
	});

	test("the addresses of a deleted machine give up the ids of their passes", async () => {
		const a = await web.set(address(), WHO);
		const { id } = ruled(a.slot);
		const first = id();
		await gateway.removeOwnerRoutes("machine", MACHINE.id);
		expect(id()).not.toBe(first);
	});

	test("is not given sign-in beside a public name that lets anyone reach the machine", async () => {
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
		const refused = /vm\.example\.test lets anyone in without this sign-in/;
		await expect(web.set(address({ auth: "login" }), WHO)).rejects.toThrow(
			refused,
		);
		expect(gateway.routes()).toEqual([]);
		const a = await web.set(address({ auth: "neo" }), WHO);
		await expect(
			web.set(address({ slot: a.slot, auth: "login" }), WHO),
		).rejects.toThrow(refused);
		expect(gateway.routes()[0]?.auth).toBe("neo");
	});
});

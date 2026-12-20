import type { Machine } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	type ExposureFacts,
	type ExposureTarget,
	exposureOf,
	loadExposureFacts,
} from "./exposure.js";

const none: ExposureFacts = {
	hostnames: [],
	stacks: [],
	exposures: [],
	routes: [],
	bridged: [],
	imageStacks: {},
};

const WEB = { id: "s-web", name: "web", direct: false, lanAccess: false };
const withWeb = (over: Partial<ExposureFacts>): ExposureFacts => ({
	...none,
	stacks: [WEB],
	imageStacks: { "nginx:1": ["web"] },
	...over,
});
const IMAGE: ExposureTarget = { kind: "image", ref: "nginx:1" };
const VM: ExposureTarget = { kind: "vm", ref: "vm-1" };

describe("exposureOf: images (through their stack)", () => {
	test.each([
		["nothing exposes the stack", withWeb({}), "internal"],
		[
			"a public name without Access",
			withWeb({
				hostnames: [
					{
						kind: "stack",
						stackId: "s-web",
						machineId: null,
						enabled: true,
						withAccess: false,
					},
				],
			}),
			"public",
		],
		[
			"a public name with Access",
			withWeb({
				hostnames: [
					{
						kind: "stack",
						stackId: "s-web",
						machineId: null,
						enabled: true,
						withAccess: true,
					},
				],
			}),
			"public-access",
		],
		[
			"a public name that is switched off does not count",
			withWeb({
				hostnames: [
					{
						kind: "stack",
						stackId: "s-web",
						machineId: null,
						enabled: false,
						withAccess: false,
					},
				],
			}),
			"internal",
		],
		[
			"a public name of another stack does not count",
			withWeb({
				hostnames: [
					{
						kind: "stack",
						stackId: "s-other",
						machineId: null,
						enabled: true,
						withAccess: false,
					},
				],
			}),
			"internal",
		],
		[
			"the opt-in LAN port (stack.direct)",
			withWeb({ stacks: [{ ...WEB, direct: true }] }),
			"lan",
		],
		[
			"the stack's LAN access",
			withWeb({ stacks: [{ ...WEB, lanAccess: true }] }),
			"lan",
		],
		[
			"an internal name for the LAN",
			withWeb({
				exposures: [{ stackId: "s-web", enabled: true, access: "lan" }],
			}),
			"lan",
		],
		[
			"an internal name that is off does not count",
			withWeb({
				exposures: [{ stackId: "s-web", enabled: false, access: "lan" }],
			}),
			"internal",
		],
		[
			"an internal name on the tailnet only",
			withWeb({
				exposures: [{ stackId: "s-web", enabled: true, access: "tailnet" }],
			}),
			"tailnet",
		],
		[
			"a gateway route for the LAN",
			withWeb({
				routes: [{ ownerKind: "stack", ownerRef: "s-web", access: "lan" }],
			}),
			"lan",
		],
		[
			"a gateway route on the tailnet only",
			withWeb({
				routes: [{ ownerKind: "stack", ownerRef: "s-web", access: "tailnet" }],
			}),
			"tailnet",
		],
		[
			"a route of a machine with the same id is not the stack's",
			withWeb({
				routes: [{ ownerKind: "machine", ownerRef: "s-web", access: "lan" }],
			}),
			"internal",
		],
		[
			"highest wins: tailnet name and a public name",
			withWeb({
				exposures: [{ stackId: "s-web", enabled: true, access: "tailnet" }],
				hostnames: [
					{
						kind: "stack",
						stackId: "s-web",
						machineId: null,
						enabled: true,
						withAccess: true,
					},
				],
			}),
			"public-access",
		],
		[
			"highest wins: public beats public + Access",
			withWeb({
				hostnames: [
					{
						kind: "stack",
						stackId: "s-web",
						machineId: null,
						enabled: true,
						withAccess: true,
					},
					{
						kind: "stack",
						stackId: "s-web",
						machineId: null,
						enabled: true,
						withAccess: false,
					},
				],
			}),
			"public",
		],
		[
			"highest wins: LAN beats tailnet",
			withWeb({
				stacks: [{ ...WEB, direct: true }],
				exposures: [{ stackId: "s-web", enabled: true, access: "tailnet" }],
			}),
			"lan",
		],
		[
			"an image that no stack runs is internal",
			{ ...none, imageStacks: {} },
			"internal",
		],
	])("%s is %s", (_name, facts, tier) => {
		expect(exposureOf(IMAGE, facts)).toBe(tier);
	});

	test("an image shared by two stacks takes the highest of them", () => {
		const facts: ExposureFacts = {
			...none,
			stacks: [
				WEB,
				{ id: "s-api", name: "api", direct: false, lanAccess: false },
			],
			imageStacks: { "nginx:1": ["web", "api"] },
			hostnames: [
				{
					kind: "stack",
					stackId: "s-api",
					machineId: null,
					enabled: true,
					withAccess: false,
				},
			],
		};
		expect(exposureOf(IMAGE, facts)).toBe("public");
	});
});

describe("exposureOf: VMs", () => {
	test.each([
		["NAT only, no routes", none, "internal"],
		[
			"a bridged NIC puts the VM on the LAN",
			{ ...none, bridged: ["vm-1"] },
			"lan",
		],
		[
			"another VM's bridge does not count",
			{ ...none, bridged: ["vm-2"] },
			"internal",
		],
		[
			"a route for the LAN",
			{
				...none,
				routes: [
					{ ownerKind: "machine", ownerRef: "vm-1", access: "lan" as const },
				],
			},
			"lan",
		],
		[
			"a route on the tailnet only",
			{
				...none,
				routes: [
					{
						ownerKind: "machine",
						ownerRef: "vm-1",
						access: "tailnet" as const,
					},
				],
			},
			"tailnet",
		],
		[
			"a public name without Access",
			{
				...none,
				hostnames: [
					{
						kind: "machine",
						stackId: null,
						machineId: "vm-1",
						enabled: true,
						withAccess: false,
					},
				],
			},
			"public",
		],
		[
			"a public name with Access",
			{
				...none,
				hostnames: [
					{
						kind: "machine",
						stackId: null,
						machineId: "vm-1",
						enabled: true,
						withAccess: true,
					},
				],
			},
			"public-access",
		],
		[
			"a bridged VM that also has a tailnet route is LAN",
			{
				...none,
				bridged: ["vm-1"],
				routes: [
					{
						ownerKind: "machine",
						ownerRef: "vm-1",
						access: "tailnet" as const,
					},
				],
			},
			"lan",
		],
	])("%s is %s", (_name, facts, tier) => {
		expect(exposureOf(VM, facts as ExposureFacts)).toBe(tier);
	});
});

describe("exposureOf: the host", () => {
	test("is always on the LAN (SSH and the gateway listen there)", () => {
		expect(exposureOf({ kind: "host" }, none)).toBe("lan");
	});
	test("a published panel without Access is public, with Access public + Access", () => {
		const name = (withAccess: boolean) => ({
			...none,
			hostnames: [
				{
					kind: "panel",
					stackId: null,
					machineId: null,
					enabled: true,
					withAccess,
				},
			],
		});
		expect(exposureOf({ kind: "host" }, name(false))).toBe("public");
		expect(exposureOf({ kind: "host" }, name(true))).toBe("public-access");
	});
	test("another kind of public name (a webhook receiver, a stack) does not make the host public", () => {
		expect(
			exposureOf(
				{ kind: "host" },
				{
					...none,
					hostnames: [
						{
							kind: "hooks",
							stackId: null,
							machineId: null,
							enabled: true,
							withAccess: false,
						},
					],
				},
			),
		).toBe("lan");
	});
});

describe("loadExposureFacts", () => {
	const dbs: Array<{ $client: { close(): void } }> = [];
	afterEach(() => {
		for (const db of dbs.splice(0)) db.$client.close();
	});

	test("reads the tables into facts; a route that does not read counts as LAN; a machine it cannot read counts as bridged", async () => {
		const db = openDb(":memory:");
		dbs.push(db);
		runMigrations(db);
		const sql = db.$client;
		sql
			.prepare(
				"insert into stack (id, name, source_kind, source, tags, restart_policy, auto_deploy, hooks, limits, lan_access, direct, created_at, updated_at) values ('s1', 'web', 'inline', '{}', '[]', 'unless-stopped', '{}', '{}', '{}', 0, '{\"service\":\"web\",\"containerPort\":80,\"hostPort\":8080}', 1, 1)",
			)
			.run();
		sql
			.prepare(
				"insert into stack (id, name, source_kind, source, tags, restart_policy, auto_deploy, hooks, limits, lan_access, created_at, updated_at) values ('s2', 'db', 'inline', '{}', '[]', 'unless-stopped', '{}', '{}', '{}', 1, 1, 1)",
			)
			.run();
		sql
			.prepare(
				"insert into public_hostname (id, stack_id, kind, hostname, zone, service, port, access, enabled, access_app_id, dns_state, created_at) values ('h1', 's1', 'stack', 'a.example.com', 'example.com', 'web', 80, '{\"kind\":\"any\"}', 1, 'app-1', 'ok', 1)",
			)
			.run();
		sql
			.prepare(
				"insert into public_hostname (id, machine_id, kind, hostname, zone, access, enabled, dns_state, created_at) values ('h2', 'vm-1', 'machine', 'b.example.com', 'example.com', '{\"kind\":\"any\"}', 0, 'ok', 1)",
			)
			.run();
		sql
			.prepare(
				"insert into stack_exposure (id, stack_id, label, service, port, enabled, access, auth, updated_at) values ('e1', 's1', 'web', 'web', 80, 1, '{\"kind\":\"tailnet\"}', 'none', 1)",
			)
			.run();
		sql
			.prepare(
				"insert into stack_exposure (id, stack_id, label, service, port, enabled, access, auth, updated_at) values ('e2', 's2', 'db', 'db', 5432, 1, '{\"kind\":\"nonsense\"}', 'none', 1)",
			)
			.run();
		sql
			.prepare(
				"insert into gateway_route (id, label, owner_kind, owner_ref, owner_slot, listener, upstream, access, auth, created_at, updated_at) values ('r1', 'vm', 'machine', 'vm-1', '', 'internal', '{}', '{\"kind\":\"lan\"}', 'none', 1, 1)",
			)
			.run();

		const machine = (id: string) => ({ id, name: id }) as Machine;
		const facts = await loadExposureFacts({
			db,
			machines: () => [machine("vm-1"), machine("vm-2"), machine("vm-3")],
			isBridged: async (m) => {
				if (m.id === "vm-1") return true;
				if (m.id === "vm-2") return false;
				throw new Error("libvirt is busy");
			},
			imageStacks: async () => ({ "nginx:1": ["web"] }),
		});

		expect(facts.stacks).toEqual([
			{ id: "s1", name: "web", direct: true, lanAccess: false },
			{ id: "s2", name: "db", direct: false, lanAccess: true },
		]);
		expect(facts.hostnames).toEqual([
			{
				kind: "stack",
				stackId: "s1",
				machineId: null,
				enabled: true,
				withAccess: true,
			},
			{
				kind: "machine",
				stackId: null,
				machineId: "vm-1",
				enabled: false,
				withAccess: false,
			},
		]);
		expect(facts.exposures).toEqual([
			{ stackId: "s1", enabled: true, access: "tailnet" },
			{ stackId: "s2", enabled: true, access: "lan" },
		]);
		expect(facts.routes).toEqual([
			{ ownerKind: "machine", ownerRef: "vm-1", access: "lan" },
		]);
		expect(facts.bridged).toEqual(["vm-1", "vm-3"]);
		expect(exposureOf({ kind: "image", ref: "nginx:1" }, facts)).toBe(
			"public-access",
		);
	});
});

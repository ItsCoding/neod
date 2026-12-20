import { createHost, MOCK_LAN } from "@neo/host";
import { type FeatureId, LanDevice, LanTopology } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { type Policy, PRESET, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { writeLanSettings } from "../lan/settings.js";

// The lan router through createApp on the mock host: the scripted LAN of 192.168.1.0/24 is found by the first round at start.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = Date.now();
const NAS = "00:11:32:00:00:03";
const MAC = "3c:22:fb:00:00:13";
const PC = MOCK_LAN.pcMac;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: FeatureId[] = ["home", "activity"]) {
	const db = openDb(":memory:");
	runMigrations(db);
	// no sweep: the first passive round is all these tests need
	writeLanSettings(db, { sweepMinutes: 0, mutePrivate: false }, T0);
	const auth = createAuth(db, { now: () => Date.now() });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => Date.now(),
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	const query = (path: string, input?: unknown) =>
		app.inject({
			method: "GET",
			url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
			headers: { cookie },
		});
	const mutate = (path: string, input?: unknown) =>
		app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify(input ?? {}),
		});
	await app.ready();
	// the first round runs after onReady, in a few ticks
	for (let i = 0; i < 20; i++) {
		const list = (await query("lan.devices")).json().result?.data ?? [];
		if (list.length > 0) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	return { app, db, query, mutate };
}

const dataOf = (res: { json(): unknown }) =>
	(res.json() as { result: { data: unknown } }).result.data;
const messageOf = (res: { json(): unknown }) =>
	(res.json() as { error?: { message?: string } }).error?.message ?? "";
const neoCodeOf = (res: { json(): unknown }) =>
	(res.json() as { error?: { data?: { neoCode?: string } } }).error?.data
		?.neoCode;

describe("reads", () => {
	test("the devices of the scripted LAN, one device, the topology, the settings, presence and the idle wake state", async () => {
		const t = await setup();
		const devices = LanDevice.array().parse(
			dataOf(await t.query("lan.devices")),
		);
		expect(devices.map((d) => d.mac)).toContain(NAS);
		expect(devices.find((d) => d.mac === NAS)).toMatchObject({
			online: true,
			ipv4: "192.168.1.248",
		});
		expect(devices.some((d) => d.mac === PC)).toBe(false);

		const one = LanDevice.parse(
			dataOf(await t.query("lan.device", { mac: MAC.toUpperCase() })),
		);
		expect(one.mac).toBe(MAC);
		const missing = await t.query("lan.device", { mac: "3c:00:00:00:00:10" });
		expect(neoCodeOf(missing)).toBe("NOT_FOUND");
		expect((await t.query("lan.device", { mac: "nope" })).statusCode).toBe(400);

		const topology = LanTopology.parse(dataOf(await t.query("lan.topology")));
		expect(topology.lan).toMatchObject({
			iface: "br0",
			sweep: "off",
			address: "192.168.1.10",
		});
		expect(topology.gateway).toEqual({
			ip: "192.168.1.1",
			mac: "f0:9f:c2:00:00:1a",
		});
		expect(topology.neo.ip).toBe("192.168.1.10");
		expect(topology.devices.length).toBe(devices.length);

		expect(dataOf(await t.query("lan.settings"))).toEqual({
			sweepMinutes: 0,
			mutePrivate: false,
		});
		const presence = dataOf(await t.query("lan.presence", { mac: NAS })) as {
			intervals: unknown[];
		};
		expect(presence.intervals).toHaveLength(1);
		expect(dataOf(await t.query("lan.wakeState", { mac: NAS }))).toEqual({
			state: "idle",
			sentAt: null,
			answeredAfterMs: null,
		});
		expect(dataOf(await t.query("lan.graph"))).toEqual({});
	});

	test("without the feature the router is not there", async () => {
		const t = await setup(["home"]);
		const res = await t.query("lan.devices");
		expect(neoCodeOf(res)).toBe("NOT_FOUND");
	});
});

describe("changes", () => {
	test("add, update, remove and settings, with the refusals", async () => {
		const t = await setup();
		const added = await t.mutate("lan.add", {
			name: "Gaming PC",
			mac: PC,
			kind: "computer",
		});
		expect(added.statusCode, added.body).toBe(200);
		expect(dataOf(added)).toMatchObject({
			mac: PC,
			name: "Gaming PC",
			manual: true,
			displayName: "Gaming PC",
		});
		expect(
			neoCodeOf(await t.mutate("lan.add", { name: "again", mac: PC })),
		).toBe("CONFLICT");
		expect(
			(await t.mutate("lan.add", { name: "x".repeat(64), mac: PC })).statusCode,
		).toBe(400);

		const updated = await t.mutate("lan.update", {
			mac: PC,
			pinned: true,
			note: "den",
		});
		expect(dataOf(updated)).toMatchObject({ pinned: true, note: "den" });
		expect(
			neoCodeOf(
				await t.mutate("lan.update", { mac: "3c:00:00:00:00:10", name: "x" }),
			),
		).toBe("NOT_FOUND");

		// an online auto device cannot be removed; a manual one can
		expect(neoCodeOf(await t.mutate("lan.remove", { mac: NAS }))).toBe(
			"CONFLICT",
		);
		expect((await t.mutate("lan.remove", { mac: PC })).statusCode).toBe(200);
		expect(neoCodeOf(await t.mutate("lan.remove", { mac: PC }))).toBe(
			"NOT_FOUND",
		);

		const settings = await t.mutate("lan.setSettings", {
			sweepMinutes: 0,
			mutePrivate: true,
		});
		expect(dataOf(settings)).toEqual({ sweepMinutes: 0, mutePrivate: true });
		expect(
			(
				await t.mutate("lan.setSettings", {
					sweepMinutes: 99,
					mutePrivate: true,
				})
			).statusCode,
		).toBe(400);
	});

	test("graph positions: a device's lives on the device, others in the setting; a bad id or number is refused; reset clears", async () => {
		const t = await setup();
		expect(
			(await t.mutate("lan.setPosition", { id: `device:${NAS}`, x: 10, y: 20 }))
				.statusCode,
		).toBe(200);
		expect(
			(await t.mutate("lan.setPosition", { id: "router", x: 1, y: 2 }))
				.statusCode,
		).toBe(200);
		expect(dataOf(await t.query("lan.graph"))).toEqual({
			router: { x: 1, y: 2 },
		});
		const nas = dataOf(await t.query("lan.device", { mac: NAS })) as {
			graphX: number;
			graphY: number;
		};
		expect([nas.graphX, nas.graphY]).toEqual([10, 20]);
		expect(
			(
				await t.mutate("lan.setPosition", {
					id: "device:fc:ff:ff:00:00:1b",
					x: 1,
					y: 1,
				})
			).statusCode,
		).toBe(400);
		expect(
			(await t.mutate("lan.setPosition", { id: "bogus", x: 1, y: 1 }))
				.statusCode,
		).toBe(400);
		expect(
			(await t.mutate("lan.setPosition", { id: "neo", x: 1e9, y: 1 }))
				.statusCode,
		).toBe(400);
		expect((await t.mutate("lan.resetLayout")).statusCode).toBe(200);
		expect(dataOf(await t.query("lan.graph"))).toEqual({});
		expect(
			(
				dataOf(await t.query("lan.device", { mac: NAS })) as {
					graphX: number | null;
				}
			).graphX,
		).toBeNull();
	});

	test("wake: a manual device without an address is sent, an online one is not, a second wake is refused", async () => {
		const t = await setup();
		await t.mutate("lan.add", { name: "Gaming PC", mac: PC });
		const woke = await t.mutate("lan.wake", { mac: PC });
		expect(dataOf(woke)).toEqual({ status: "sent" });
		expect(dataOf(await t.query("lan.wakeState", { mac: PC }))).toMatchObject({
			state: "sent",
		});
		const again = await t.mutate("lan.wake", { mac: PC });
		expect(again.statusCode).toBe(409);
		expect(messageOf(again)).toBe("Wait a few seconds before waking it again.");
		expect(dataOf(await t.mutate("lan.wake", { mac: NAS }))).toEqual({
			status: "alreadyOnline",
		});
		expect(
			neoCodeOf(await t.mutate("lan.wake", { mac: "3c:00:00:00:00:10" })),
		).toBe("NOT_FOUND");
		expect((await t.mutate("lan.wake", { mac: "nope" })).statusCode).toBe(400);
	});
});

describe("access", () => {
	test("a view-only network app reads but cannot change", async () => {
		const t = await setup();
		const policy: Policy = structuredClone(PRESET);
		policy.levels.network.lan = "view";
		writePolicy(t.db, policy, "owner", T0);
		expect((await t.query("lan.devices")).statusCode).toBe(200);
		expect((await t.query("lan.topology")).statusCode).toBe(200);
		expect((await t.query("lan.settings")).statusCode).toBe(200);
		for (const [path, input] of [
			["lan.wake", { mac: NAS }],
			["lan.add", { name: "x", mac: PC }],
			["lan.update", { mac: NAS, pinned: true }],
			["lan.remove", { mac: NAS }],
			["lan.setSettings", { sweepMinutes: 0, mutePrivate: false }],
			["lan.setPosition", { id: "neo", x: 1, y: 1 }],
			["lan.resetLayout", {}],
		] as const) {
			const res = await t.mutate(path, input);
			expect(res.statusCode, path).toBe(403);
			expect(messageOf(res), path).toMatch(/view only/);
		}
	});

	test("the topology blanks what another hidden app knows: Tailscale peers follow the publishing row", async () => {
		const t = await setup();
		const before = LanTopology.parse(dataOf(await t.query("lan.topology")));
		expect(before.tailnet.map((p) => p.name)).toContain(
			"reverse-proxy.example-tailnet.ts.net",
		);
		const policy: Policy = structuredClone(PRESET);
		policy.levels.publishing.lan = "hidden";
		policy.levels.machines.lan = "hidden";
		policy.levels.docker.lan = "hidden";
		writePolicy(t.db, policy, "owner", T0);
		const res = await t.query("lan.topology");
		expect(res.statusCode).toBe(200);
		const after = LanTopology.parse(dataOf(res));
		expect(after.tailnet.map((p) => p.name)).toEqual(
			before.tailnet.map((_, i) => `Peer ${i + 1}`),
		);
		expect(after.tailnet.every((p) => p.ips.length === 0)).toBe(true);
		expect(JSON.stringify(after)).not.toContain("example-tailnet");
		// the LAN devices of the network app itself stay
		expect(after.devices.length).toBe(before.devices.length);
	});

	test("a hidden network app answers nothing", async () => {
		const t = await setup();
		const policy: Policy = structuredClone(PRESET);
		policy.levels.network.lan = "hidden";
		writePolicy(t.db, policy, "owner", T0);
		expect((await t.query("lan.devices")).statusCode).toBe(403);
		expect((await t.mutate("lan.wake", { mac: NAS })).statusCode).toBe(403);
	});
});

describe("audit", () => {
	test("rows carry ids only: no name, note or address", async () => {
		const t = await setup();
		await t.mutate("lan.add", {
			name: "Secret Name",
			mac: PC,
			note: "secret note",
		});
		await t.mutate("lan.update", {
			mac: PC,
			name: "Other Secret",
			pinned: true,
		});
		await t.mutate("lan.wake", { mac: PC });
		await t.mutate("lan.setSettings", { sweepMinutes: 0, mutePrivate: true });
		await t.mutate("lan.setPosition", { id: `device:${NAS}`, x: 1, y: 2 });
		await t.mutate("lan.setPosition", { id: "vm:Secret-VM", x: 1, y: 2 });
		await t.mutate("lan.setPosition", { id: "docker:secret_net", x: 1, y: 2 });
		await t.mutate("lan.setPosition", { id: "peer:secret-laptop", x: 1, y: 2 });
		await t.mutate("lan.setPosition", { id: "seg:bridged", x: 1, y: 2 });
		await t.mutate("lan.setPosition", { id: "internet", x: 1, y: 2 });
		await t.mutate("lan.resetLayout");
		await t.mutate("lan.wake", { mac: NAS }); // already online: nothing sent, nothing audited
		await t.mutate("lan.remove", { mac: PC });
		const rows = t.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action.startsWith("lan."));
		expect(rows.map((r) => [r.action, r.target])).toEqual([
			["lan.device.add", PC],
			["lan.device.update", PC],
			["lan.device.wake", PC],
			["lan.settings.set", null],
			["lan.graph.set", `device:${NAS}`],
			["lan.graph.set", "vm"],
			["lan.graph.set", "docker"],
			["lan.graph.set", "peer"],
			["lan.graph.set", "seg"],
			["lan.graph.set", "internet"],
			["lan.graph.reset", null],
			["lan.device.remove", PC],
		]);
		const text = JSON.stringify(rows);
		for (const secret of [
			"Secret Name",
			"Other Secret",
			"secret note",
			"192.168.1",
			"Gaming PC",
			"Secret-VM",
			"secret_net",
			"secret-laptop",
		])
			expect(text).not.toContain(secret);
	});
});

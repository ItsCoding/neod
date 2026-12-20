import { createHost, createMockNetflows } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { createNetflows, type NetflowsWiring } from "../netflows/wiring.js";
import { appRouter } from "./index.js";

let db: Db;
let now: number;
let active: boolean;
let features: string[];
let wiring: NetflowsWiring;
let geoipUpdates: number;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = Math.floor(1_800_000_000_000 / 86_400_000) * 86_400_000;
	active = true;
	features = ["activity"];
	geoipUpdates = 0;
	const host = {
		...createHost({ NEO_HOST: "mock" }),
		netflows: createMockNetflows({ tickMs: 20 }),
	};
	wiring = createNetflows({
		db,
		host,
		clock: () => now,
		jobs: {
			register: () => {},
			start: async () => {
				geoipUpdates++;
				return { id: "abcdefghijkl" } as never;
			},
		},
		docker: true,
		machines: true,
		tunnelPort: 8444,
		geoipDir: "/nonexistent/neo-geoip",
		onError: () => {},
	});
});
afterEach(() => {
	wiring.stop();
	db.$client.close();
});

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { netflows: wiring.service },
		deps: {
			db,
			clock: () => now,
			auth: {
				isActive: () => active,
			},
			config: { features },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = (over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(over));

const audits = () =>
	db.$client
		.prepare("select action, target, actor, detail from audit order by id")
		.all() as {
		action: string;
		target: string | null;
		actor: string | null;
		detail: string | null;
	}[];

const OWNER = "stack:immich";
const SERIES = {
	owner: OWNER,
	direction: "out",
	peerIp: "1.1.1.1",
	port: 443,
	proto: "tcp",
	scope: "internet",
	range: "24h",
} as const;

describe("access", () => {
	test("every call is refused without a session", async () => {
		const anon = caller({ session: null } as never);
		const calls: Array<() => Promise<unknown>> = [
			() => anon.netflows.status(),
			() => anon.netflows.query({}),
			() => anon.netflows.series(SERIES),
			() => anon.netflows.owners({ range: "24h" }),
			() => anon.netflows.newDestinations(),
			() => anon.netflows.alerts(),
			() => anon.netflows.setEnabled({ enabled: true }),
			() => anon.netflows.setAlert({ owner: OWNER, on: true }),
			() => anon.netflows.dismissNew({ owner: OWNER, key: "x" }),
			() => anon.netflows.deleteHistory(),
			() => anon.netflows.geoipUpdate(),
		];
		for (const call of calls)
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(audits()).toEqual([]);
		expect(wiring.service.isEnabled()).toBe(false);
	});

	test("without the feature the router does not exist", async () => {
		features = [];
		await expect(caller().netflows.status()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			caller().netflows.setEnabled({ enabled: true }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("input is checked: unknown keys, bad owners and oversized text are refused", async () => {
		const c = caller();
		await expect(c.netflows.query({ extra: 1 } as never)).rejects.toMatchObject(
			{ code: "BAD_REQUEST" },
		);
		await expect(
			c.netflows.query({ search: "x".repeat(201) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.netflows.setAlert({ owner: "nope", on: true }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.netflows.setEnabled({ enabled: true, extra: 1 } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("the calls", () => {
	test("setEnabled starts and stops the capture, with an audit row each", async () => {
		const c = caller();
		const on = await c.netflows.setEnabled({ enabled: true });
		expect(on.enabled).toBe(true);
		expect(on.learningUntil).toBe(now + 86_400_000);
		expect(wiring.service.isEnabled()).toBe(true);
		const off = await c.netflows.setEnabled({ enabled: false });
		expect(off).toMatchObject({
			enabled: false,
			sources: { ct: "off", ctdump: "off", pcap: "off" },
		});
		expect(audits().map((a) => [a.action, a.actor])).toEqual([
			["netflows.enable", "owner-1"],
			["netflows.disable", "owner-1"],
		]);
	});

	test("setAlert, dismissNew, deleteHistory and geoipUpdate each write an audit row with names only", async () => {
		const c = caller();
		await c.netflows.setAlert({ owner: OWNER, on: true });
		expect(await c.netflows.alerts()).toEqual([OWNER]);
		await c.netflows.dismissNew({ owner: OWNER, key: "api.example.org" });
		// a key that is an address is not written to the audit trail (M9)
		await c.netflows.dismissNew({ owner: OWNER, key: "203.0.113.9" });
		await c.netflows.dismissNew({ owner: OWNER, key: "2001:db8::7" });
		await c.netflows.deleteHistory();
		const job = await c.netflows.geoipUpdate();
		expect(job).toEqual({ jobId: "abcdefghijkl" });
		await c.netflows.setAlert({ owner: OWNER, on: false });
		expect(await c.netflows.alerts()).toEqual([]);
		expect(
			audits().map((a) => [
				a.action,
				a.target,
				a.detail && JSON.parse(a.detail),
			]),
		).toEqual([
			["netflows.alert", OWNER, { on: true }],
			["netflows.dismiss", OWNER, { key: "api.example.org" }],
			["netflows.dismiss", OWNER, { basis: "ip" }],
			["netflows.dismiss", OWNER, { basis: "ip" }],
			["netflows.history.delete", null, null],
			["netflows.geoip.update", null, { job: "abcdefghijkl" }],
			["netflows.alert", OWNER, { on: false }],
		]);
	});

	test("the reads return what the schemas allow", async () => {
		const c = caller();
		expect(await c.netflows.status()).toMatchObject({ enabled: false });
		const r = await c.netflows.query({});
		expect(r).toMatchObject({ rows: [], total: 0, capped: false });
		expect(await c.netflows.newDestinations()).toEqual([]);
		expect(await c.netflows.owners({ range: "24h" })).toEqual([]);
		await expect(
			c.netflows.owners({ range: "5y" } as never),
		).rejects.toBeTruthy();
		expect(await c.netflows.series(SERIES)).toEqual({
			stepMs: 300_000,
			points: [],
		});
		await expect(
			c.netflows.series({ ...SERIES, peerIp: "x".repeat(70) }),
		).rejects.toBeTruthy();
	});
});

describe("live", () => {
	test("a snapshot at once, and nothing is sent or kept after the client leaves", async () => {
		const c = caller();
		const subscribers = () =>
			(wiring.service as unknown as { subscribers: Set<unknown> }).subscribers
				.size;
		const stream = (await c.netflows.live())[Symbol.asyncIterator]();
		const first = await stream.next();
		expect(first.done).toBe(false);
		expect(first.value).toMatchObject({ rows: [], ticker: [], lossy: false });
		expect(subscribers()).toBe(1);
		// the client leaves: the service forgets it and keeps no timer for it
		await stream.return?.();
		expect(subscribers()).toBe(0);
	});

	test("a session that was revoked stops receiving", async () => {
		const c = caller();
		const stream = (await c.netflows.live())[Symbol.asyncIterator]();
		await stream.next();
		active = false;
		// the next message (the service sends one every two seconds) ends the stream with UNAUTHENTICATED
		await expect(stream.next()).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
	}, 10_000);
});

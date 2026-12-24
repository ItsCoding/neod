import type { ActivityDriver, RawSystemFacts, ScopeCounters } from "@neo/host";
import type { ActivityLiveEvent, HostSample } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { ActivityCollector } from "./collector.js";
import { ActivityEvents } from "./events.js";
import { ActivityService } from "./service.js";
import { ActivityStore } from "./store.js";

const ID = "a531ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58171";
const T0 = 1_800_000_000_000;

const rawFacts = (usedBytes: number, at: number): RawSystemFacts => ({
	at,
	cpuCount: 4,
	load: { one: 1, five: 1, fifteen: 1 },
	memory: { totalBytes: 100, usedBytes: 50 },
	swap: { totalBytes: 0, usedBytes: 0 },
	pressure: { cpu: null, memory: null, io: null },
	uptimeSeconds: 10,
	mounts: [{ mount: "/", fstype: "ext4", totalBytes: 1000, usedBytes }],
	sensors: [],
	failedUnits: { known: true, units: [] },
});

function manualTimers() {
	const pending: { id: number; ms: number; callback: () => void }[] = [];
	let nextId = 1;
	const timers: Timers = {
		setTimeout(callback, ms) {
			const id = nextId++;
			pending.push({ id, ms, callback });
			return id;
		},
		clearTimeout(handle) {
			const index = pending.findIndex((entry) => entry.id === handle);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	return { timers, pending };
}

function harness() {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = {
		now: T0,
		cpuUsec: 0,
		factsFail: false,
		scopesFail: false,
		factsCalls: 0,
		polled: [] as number[],
	};
	const { timers, pending } = manualTimers();
	const errors: unknown[] = [];
	const activity: ActivityDriver = {
		async tcpSockets() {
			throw new Error("not used");
		},
		async nfsTables() {
			throw new Error("not used");
		},
		async diskCounters() {
			throw new Error("not used");
		},
		async scopes() {
			if (state.scopesFail) throw new Error("scopes");
			const scope: ScopeCounters = {
				path: `system.slice/docker-${ID}.scope`,
				cpuUsec: state.cpuUsec,
				memoryBytes: 10,
				memoryLimitBytes: null,
				ioReadBytes: 0,
				ioWriteBytes: 0,
				pids: 1,
			};
			return {
				available: true,
				reason: null,
				at: state.now,
				cpuCount: 4,
				memTotalBytes: 100,
				scopes: [scope],
			};
		},
		async facts() {
			state.factsCalls++;
			if (state.factsFail) throw new Error("facts");
			return rawFacts(500, state.now);
		},
	};
	const store = new ActivityStore({
		db,
		clock: () => state.now,
		onError: (e) => errors.push(e),
	});
	const events = new ActivityEvents({ db, clock: () => state.now });
	const host: HostSample = {
		timestamp: T0,
		cpuPercent: 10,
		load1: 0,
		load5: 0,
		load15: 0,
		memory: { total: 100, used: 40, cache: 0 },
		disk: { total: 1, used: 0, readBps: 0, writeBps: 0 },
		network: [],
	};
	const service = new ActivityService({
		collector: new ActivityCollector({
			activity,
			docker: {
				async containers() {
					return [
						{
							id: ID,
							name: "web-1",
							stack: null,
							project: "web",
							service: "web",
							image: "x",
							imageId: "sha256:x",
							state: "running",
							health: null,
							exitCode: null,
							startedAt: null,
							restartCount: 0,
							ports: [],
							networks: [],
							labels: {},
						},
					];
				},
				async stats() {
					return [];
				},
			},
			clock: () => state.now,
		}),
		store,
		events,
		host: () => host,
		facts: () => activity.facts(),
		poll: (now) => state.polled.push(now),
		clock: () => state.now,
		timers,
		onError: (e) => errors.push(e),
	});
	async function tick(afterMs: number, cpuStep = 4_000_000): Promise<void> {
		state.now += afterMs;
		state.cpuUsec += cpuStep;
		pending.shift()?.callback();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return { service, store, events, state, pending, errors, tick, db };
}

describe("cadence", () => {
	test("30 s without a subscriber, 5 s with one", async () => {
		const h = harness();
		h.service.start();
		expect(h.pending[0]?.ms).toBe(0);
		await h.tick(0);
		expect(h.pending[0]?.ms).toBe(30_000);
		const unsubscribe = h.service.subscribe(() => {});
		expect(h.pending[0]?.ms).toBe(5_000);
		await h.tick(5_000);
		expect(h.pending[0]?.ms).toBe(5_000);
		unsubscribe();
		await h.tick(5_000);
		expect(h.pending[0]?.ms).toBe(30_000);
	});

	test("stop clears the timer and nothing is armed again", async () => {
		const h = harness();
		h.service.start();
		h.service.stop();
		expect(h.pending).toHaveLength(0);
		h.service.subscribe(() => {});
		expect(h.pending).toHaveLength(0);
	});

	test("a failing round is reported and the next one still runs", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		h.state.scopesFail = true;
		await h.tick(30_000);
		expect(h.pending).toHaveLength(1);
		h.state.scopesFail = false;
		await h.tick(30_000);
		expect(h.service.snapshot()?.sources.cgroups.ok).toBe(true);
	});
});

describe("subscription", () => {
	test("a subscriber gets the newest snapshot first, then one delta per round, with the disks in the rows", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		const got: ActivityLiveEvent[] = [];
		h.service.subscribe((e) => got.push(e));
		expect(got[0]?.kind).toBe("snapshot");
		await h.tick(5_000);
		expect(got[1]?.kind).toBe("delta");
		const delta = got[1];
		const rows = delta?.kind === "delta" ? delta.snapshot.rows : [];
		expect(rows.map((r) => `${r.kind}:${r.key}`).sort()).toEqual(
			["container:web-1", "disk:/", "host:host", "stack:web"].sort(),
		);
		expect(rows.find((r) => r.key === "web-1")?.cpuPct).toBe(20);
	});

	test("a listener that throws does not stop the others or the sampling", async () => {
		const h = harness();
		h.service.start();
		h.service.subscribe((e) => {
			if (e.kind === "delta") throw new Error("listener");
		});
		const ok: string[] = [];
		h.service.subscribe((e) => ok.push(e.kind));
		await h.tick(0);
		expect(ok).toEqual(["snapshot", "delta"]);
		expect(h.errors).toHaveLength(1);
		expect(h.pending).toHaveLength(1);
	});
});

describe("saving", () => {
	test("rounds are saved: a minute of them is a row per series, history reads it back, and the disk keeps its used bytes", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		for (let i = 0; i < 12; i++) await h.tick(5_000);
		const history = h.service.history({
			kind: "container",
			key: "web-1",
			range: "1h",
		});
		expect(history).toHaveLength(1);
		// 4 CPU-seconds per 5 s on 4 CPUs
		expect(history[0]?.cpuPct).toBeCloseTo(20, 5);
		const disk = h.service.history({ kind: "disk", key: "/", range: "1h" });
		expect(disk[0]).toMatchObject({ usedBytes: 500, totalBytes: 1000 });
		const hosts = h.service.history({ kind: "host", key: "host", range: "1h" });
		expect(hosts[0]?.cpuPct).toBe(10);
		expect(h.service.series({ kind: "container", range: "1h" })).toHaveLength(
			1,
		);
	});

	test("history survives a restart: a new service over the same database answers the same", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		for (let i = 0; i < 12; i++) await h.tick(5_000);
		const again = new ActivityStore({ db: h.db, clock: () => h.state.now });
		expect(again.history("container", "web-1", "1h")).toHaveLength(1);
	});

	test("a failing store is reported but the live view goes on", async () => {
		const h = harness();
		h.db.$client.exec(
			"create trigger nope before insert on activity_sample begin select raise(abort, 'no'); end;",
		);
		const got: string[] = [];
		h.service.subscribe((e) => got.push(e.kind));
		h.service.start();
		await h.tick(0);
		for (let i = 0; i < 13; i++) await h.tick(5_000);
		expect(got.filter((k) => k === "delta").length).toBeGreaterThan(10);
		expect(h.errors.length).toBeGreaterThan(0);
	});
});

describe("system facts", () => {
	test("system() builds the facts with a forecast per disk, and caches for 10 s", async () => {
		const h = harness();
		const first = await h.service.system();
		expect(first.disks[0]).toMatchObject({ mount: "/", usedBytes: 500 });
		expect(first.disks[0]?.forecast.reason).toBe("short-history");
		expect(first.smart.available).toBe(false);
		const calls = h.state.factsCalls;
		await h.service.system();
		expect(h.state.factsCalls).toBe(calls);
		h.state.now += 11_000;
		await h.service.system();
		expect(h.state.factsCalls).toBe(calls + 1);
	});

	test("a failed read gives the last good facts; with none at all it is an UNAVAILABLE answer", async () => {
		const h = harness();
		h.state.factsFail = true;
		await expect(h.service.system()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		h.state.factsFail = false;
		await h.service.system();
		h.state.factsFail = true;
		h.state.now += 11_000;
		const stale = await h.service.system();
		expect(stale.disks).toHaveLength(1);
	});

	test("the sampler reads the facts at most every 30 s", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		const calls = h.state.factsCalls;
		h.service.subscribe(() => {});
		await h.tick(5_000);
		await h.tick(5_000);
		expect(h.state.factsCalls).toBe(calls);
		await h.tick(25_000);
		expect(h.state.factsCalls).toBe(calls + 1);
	});
});

describe("polling the records", () => {
	test("poll runs about once a minute", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		h.service.subscribe(() => {});
		for (let i = 0; i < 13; i++) await h.tick(5_000);
		expect(h.state.polled).toHaveLength(2);
	});
});

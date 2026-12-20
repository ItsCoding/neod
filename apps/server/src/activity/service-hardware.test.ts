import type { HardwareDriver, RawHardware } from "@neo/host";
import type { ActivitySnapshot, HardwareLive } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import type { ActivityCollector } from "./collector.js";
import { ActivityEvents } from "./events.js";
import { HardwareCollector } from "./hardware.js";
import { MetricStore } from "./metric-store.js";
import { ActivityService } from "./service.js";
import { ActivityStore } from "./store.js";

// The hardware round inside the Activity service: it runs beside the Activity round, is saved in the metric table, is published
// to hardware listeners, and can never stop the rest.

const T0 = 1_800_000_000_000;
const OK = { ok: true, reason: null };
const SOURCES = Object.fromEntries(
	[
		"cpu",
		"cpufreq",
		"cpuidle",
		"temperature",
		"gpu",
		"memory",
		"disk",
		"nfs",
		"network",
	].map((n) => [n, OK]),
);

function reading(at: number, patch: Partial<RawHardware> = {}): RawHardware {
	const t = (at - T0) / 1000;
	return {
		at,
		threads: [
			{
				id: 0,
				core: 0,
				busy: t * 25,
				total: t * 100,
				mhz: 3000,
				deepIdleUs: t * 5e5,
			},
			{
				id: 1,
				core: 0,
				busy: t * 50,
				total: t * 100,
				mhz: 3100,
				deepIdleUs: t * 2e5,
			},
		],
		temps: [{ chip: "k10temp", label: "Tctl", celsius: 60, highCelsius: null }],
		gpu: null,
		memory: {
			swapInPages: 0,
			swapOutPages: 0,
			majFaults: 0,
			oomKills: 0,
			dirtyBytes: 0,
		},
		disks: [],
		nfs: [],
		network: {
			tcpRetrans: 0,
			tcpInErrs: 0,
			established: 1,
			conntrack: 1,
			conntrackMax: 10,
			openFiles: 10,
		},
		sources: SOURCES,
		...patch,
	};
}

function harness(
	options: {
		hardware?: boolean;
		failDriver?: boolean;
		throwRound?: boolean;
		/** The driver's read waits until `state.release()` is called. */
		stuckDriver?: boolean;
	} = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = {
		now: T0,
		driverFails: options.failDriver ?? false,
		collectFails: false,
		stuck: options.stuckDriver ?? false,
		reads: 0,
		release: () => {},
	};
	const gate = new Promise<void>((resolve) => {
		state.release = resolve;
	});
	const pending: { id: number; ms: number; callback: () => void }[] = [];
	let nextId = 1;
	const timers: Timers = {
		setTimeout(callback, ms) {
			const id = nextId++;
			pending.push({ id, ms, callback });
			return id;
		},
		clearTimeout(handle) {
			const index = pending.findIndex((e) => e.id === handle);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	const errors: unknown[] = [];
	const driver: HardwareDriver = {
		async read() {
			state.reads++;
			if (state.stuck) await gate;
			if (state.driverFails) throw new Error("EIO");
			return reading(state.now);
		},
		async facts() {
			return {
				pstateMode: "active",
				governor: "powersave",
				boost: "on",
				energyProfile: "performance",
				cpuModel: "Test CPU",
				threadCount: 2,
				coreCount: 1,
			};
		},
	};
	const collector = new HardwareCollector({
		hardware: driver,
		clock: () => state.now,
	});
	if (options.throwRound)
		collector.round = async () => {
			throw new Error("boom");
		};
	const metrics = new MetricStore({
		db,
		clock: () => state.now,
		onError: (e) => errors.push(e),
	});
	const activityCollector = {
		async collect(): Promise<ActivitySnapshot> {
			if (state.collectFails) throw new Error("collect");
			return {
				at: state.now,
				hostCpuCount: 2,
				memTotalBytes: 100,
				sources: {
					cgroups: OK,
					docker: OK,
					libvirt: OK,
				},
				rows: [
					{
						kind: "host",
						key: "host",
						name: "Host",
						stack: null,
						service: null,
						cpuPct: 5,
						memBytes: 1,
						ioReadBps: 0,
						ioWriteBps: 0,
						netRxBps: 0,
						netTxBps: 0,
						usedBytes: null,
						totalBytes: null,
						pids: null,
						state: null,
					},
				],
			};
		},
	} as unknown as ActivityCollector;
	const service = new ActivityService({
		collector: activityCollector,
		store: new ActivityStore({ db, clock: () => state.now }),
		events: new ActivityEvents({ db, clock: () => state.now }),
		hardware:
			options.hardware === false ? undefined : { collector, store: metrics },
		host: () => null,
		facts: async () => ({
			at: state.now,
			cpuCount: 2,
			load: { one: 0, five: 0, fifteen: 0 },
			memory: { totalBytes: 100, usedBytes: 50 },
			swap: { totalBytes: 0, usedBytes: 0 },
			pressure: { cpu: null, memory: null, io: null },
			uptimeSeconds: 1,
			mounts: [],
			sensors: [],
			failedUnits: { known: true, units: [] },
		}),
		clock: () => state.now,
		timers,
		hardwareTimeoutMs: 20,
		onError: (e) => errors.push(e),
	});
	async function tick(afterMs: number) {
		state.now += afterMs;
		pending.shift()?.callback();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return { service, metrics, state, pending, errors, tick, collector };
}

describe("the hardware round", () => {
	test("runs with the Activity round and its values are saved in the metric store", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		for (let i = 0; i < 4; i++) await h.tick(30_000);
		const series = h.service.hardwareSeries({
			names: ["cpu.temp.tctl", "cpu.thread.1.usage", "cpu.thread.0.usage"],
			range: "1h",
		});
		expect(series.map((s) => s.points.length > 0)).toEqual([true, true, true]);
		expect(series[1]?.points[0]?.value).toBe(50);
		expect(series[2]?.points[0]?.value).toBe(25);
		expect(h.errors).toEqual([]);
	});

	test("a hardware failure does not stop the Activity round or its rows, and the snapshot says so", async () => {
		const h = harness({ failDriver: true });
		h.service.start();
		await h.tick(0);
		await h.tick(30_000);
		const snap = h.service.snapshot();
		expect(snap?.rows.map((r) => r.key)).toEqual(["host"]);
		expect(snap?.sources.hardware?.ok).toBe(false);
		expect(snap?.sources.hardware?.reason).toMatch(
			/hardware files could not be read/,
		);
		expect(h.errors).toEqual([]);
		// and it recovers
		h.state.driverFails = false;
		await h.tick(30_000);
		await h.tick(30_000);
		expect(h.service.snapshot()?.sources.hardware?.ok).toBe(true);
	});

	test("a hardware round that throws outright is reported and the Activity round goes on", async () => {
		const h = harness({ throwRound: true });
		h.service.start();
		await h.tick(0);
		await h.tick(30_000);
		expect(h.service.snapshot()?.rows).toHaveLength(1);
		expect(h.service.snapshot()?.sources.hardware).toBeUndefined();
		expect(h.errors).toHaveLength(2);
		expect(h.pending).toHaveLength(1);
	});

	test("an Activity round that fails does not break the next one, hardware included", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		h.state.collectFails = true;
		await h.tick(30_000);
		expect(h.errors).toHaveLength(1);
		h.state.collectFails = false;
		await h.tick(30_000);
		expect(h.service.snapshot()?.sources.hardware?.ok).toBe(true);
	});

	test("the summary in the snapshot is ok when at least one source answered, and only then says why not", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		// no helper: power is not ok, the other sources are
		expect(h.service.snapshot()?.sources.hardware).toEqual({
			ok: true,
			reason: null,
		});
	});

	test("a read that never returns cannot stop the Activity rounds, is not started a second time, and the snapshot says so", async () => {
		const h = harness({ stuckDriver: true });
		h.service.start();
		await h.tick(0);
		// the real (short) timeout of the hardware round ends the first round
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(h.service.snapshot()?.rows.map((r) => r.key)).toEqual(["host"]);
		expect(h.service.snapshot()?.sources.hardware).toEqual({
			ok: false,
			reason: expect.stringMatching(/taking too long/),
		});
		expect(h.pending).toHaveLength(1);
		expect(h.state.reads).toBe(1);
		// later rounds keep their cadence and do not start another read
		for (let i = 0; i < 3; i++) {
			await h.tick(30_000);
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(h.service.snapshot()?.at).toBe(h.state.now);
			expect(h.service.snapshot()?.sources.hardware?.ok).toBe(false);
		}
		expect(h.state.reads).toBe(1);
		expect(h.errors).toEqual([]);
		// when the stuck read finally ends, a new round may start again
		h.state.stuck = false;
		h.state.release();
		await new Promise((resolve) => setTimeout(resolve, 5));
		await h.tick(30_000);
		await h.tick(30_000);
		expect(h.state.reads).toBeGreaterThan(1);
		expect(h.service.snapshot()?.sources.hardware?.ok).toBe(true);
	});

	test("without a hardware option nothing changes: no hardware key in the sources, series is NOT_FOUND", async () => {
		const h = harness({ hardware: false });
		h.service.start();
		await h.tick(0);
		expect(h.service.snapshot()?.sources).not.toHaveProperty("hardware");
		expect(() =>
			h.service.hardwareSeries({ names: ["a"], range: "1h" }),
		).toThrow(/Not found/);
		await expect(h.service.hardwareFacts()).rejects.toThrow(/Not found/);
	});
});

describe("hardware subscribers", () => {
	test("get the newest reading when they join and a new one each round", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		await h.tick(30_000);
		const got: HardwareLive[] = [];
		h.service.subscribeHardware((live) => got.push(live));
		expect(got).toHaveLength(1);
		expect(got[0]?.threads).toHaveLength(2);
		await h.tick(5_000);
		expect(got).toHaveLength(2);
		expect(got[1]?.at).toBe(h.state.now);
	});

	test("one that joins before the first round gets nothing until there is a reading", async () => {
		const h = harness();
		const got: HardwareLive[] = [];
		h.service.start();
		h.service.subscribeHardware((live) => got.push(live));
		expect(got).toEqual([]);
		await h.tick(0);
		expect(got).toHaveLength(1);
	});

	test("a hardware subscriber alone puts the sampler on the 5 s cadence, and leaving returns it to 30 s", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		expect(h.pending[0]?.ms).toBe(30_000);
		const unsubscribe = h.service.subscribeHardware(() => {});
		expect(h.service.hardwareSubscriberCount).toBe(1);
		expect(h.pending[0]?.ms).toBe(5_000);
		await h.tick(5_000);
		expect(h.pending[0]?.ms).toBe(5_000);
		unsubscribe();
		expect(h.service.hardwareSubscriberCount).toBe(0);
		await h.tick(5_000);
		expect(h.pending[0]?.ms).toBe(30_000);
	});

	test("a listener that throws does not stop the others or the round", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		const got: HardwareLive[] = [];
		h.service.subscribeHardware(() => {
			throw new Error("listener");
		});
		h.service.subscribeHardware((live) => got.push(live));
		await h.tick(5_000);
		expect(got.length).toBeGreaterThan(0);
		expect(h.errors.length).toBeGreaterThan(0);
		expect(h.service.snapshot()?.rows).toHaveLength(1);
	});
});

describe("hardware facts", () => {
	test("merge the driver's facts with the sources of the last round", async () => {
		const h = harness();
		h.service.start();
		await h.tick(0);
		const facts = await h.service.hardwareFacts();
		expect(facts).toMatchObject({
			pstateMode: "active",
			cpuModel: "Test CPU",
			threadCount: 2,
			coreCount: 1,
		});
		expect(facts.sources.cpu).toEqual(OK);
		expect(facts.sources.power?.ok).toBe(false);
	});
});

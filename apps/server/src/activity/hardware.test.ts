import type { HardwareDriver, RawHardware, RawThread } from "@neo/host";
import {
	HardwareLive,
	HardwareSeriesName,
	NeoError,
	POWER_UNREADABLE_MESSAGE,
	type PowerReadResult,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { delta, HardwareCollector, perSecond } from "./hardware.js";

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

/** A reading of a 12 thread machine like the NUC; `t` is seconds since T0, the counters rise at fixed rates. */
function reading(t: number, patch: Partial<RawHardware> = {}): RawHardware {
	const threads: RawThread[] = Array.from({ length: 12 }, (_, id) => ({
		id,
		core: id - (id % 2),
		busy: Math.round(t * 100 * 0.25),
		total: Math.round(t * 100),
		mhz: 2000 + id * 100,
		deepIdleUs: Math.round(t * 1e6 * 0.5),
	}));
	return {
		at: T0 + t * 1000,
		threads,
		temps: [
			{ chip: "k10temp", label: "Tctl", celsius: 55.75, highCelsius: null },
			{ chip: "amdgpu", label: "edge", celsius: 44, highCelsius: 90 },
		],
		gpu: {
			busyPct: 3,
			mhz: 400,
			tempC: 44,
			powerW: 17,
			vramUsed: 100,
			vramTotal: 512,
			gttUsed: 10,
			gttTotal: 1000,
		},
		memory: {
			swapInPages: 1000 + t * 10,
			swapOutPages: 2000 + t * 20,
			majFaults: 500 + t * 5,
			oomKills: 0,
			dirtyBytes: 4096,
		},
		disks: [
			{
				name: "sda",
				readBytes: t * 1_000_000,
				writeBytes: t * 500_000,
				ios: t * 100,
				busyMs: t * 250,
			},
		],
		nfs: [
			{
				name: "movies",
				readBytes: t * 2_000_000,
				writeBytes: 0,
				requests: t * 10,
				rttMs: t * 10 * 6,
			},
		],
		network: {
			tcpRetrans: 100 + t * 2,
			tcpInErrs: 7 + t,
			established: 6,
			conntrack: 148,
			conntrackMax: 262144,
			openFiles: 2688,
		},
		sources: SOURCES,
		...patch,
	};
}

function driver(
	readings: (RawHardware | Error)[],
): HardwareDriver & { reads: number } {
	let i = 0;
	const d = {
		reads: 0,
		async read() {
			d.reads += 1;
			const next = readings[Math.min(i++, readings.length - 1)];
			if (next instanceof Error) throw next;
			return next as RawHardware;
		},
		async facts() {
			return {
				pstateMode: "active",
				governor: "powersave",
				boost: "on",
				energyProfile: "performance",
				cpuModel: "AMD Ryzen 5 5600U",
				threadCount: 12,
				coreCount: 6,
			};
		},
	};
	return d;
}

/** A helper that answers `power.read` from a script; a script entry that is an Error is thrown. */
function helper(script: (PowerReadResult | Error)[], available = true) {
	let i = 0;
	const h = {
		calls: 0,
		availableChecks: 0,
		async available() {
			h.availableChecks += 1;
			return available;
		},
		async call(op: string) {
			h.calls += 1;
			expect(op).toBe("power.read");
			const next = script[Math.min(i++, script.length - 1)];
			if (next instanceof Error) throw next;
			return next as never;
		},
	};
	return h;
}

const energy = (
	pkg: number,
	core: number,
	range = 65_532_610_987,
): PowerReadResult => ({
	domains: [
		{ name: "package-0", energyUj: pkg, rangeUj: range },
		{ name: "core", energyUj: core, rangeUj: range },
	],
});

/** A clock the test steps; the collector reads it when it takes a power reading. */
function clock(start = T0) {
	const c = { now: start, fn: () => c.now };
	return c;
}

describe("delta and perSecond", () => {
	test("a counter that went down, a missing one and a zero interval have no rate", () => {
		expect(delta(5, 9)).toBe(4);
		expect(delta(5, 5)).toBe(0);
		expect(delta(9, 5)).toBeNull();
		expect(delta(null, 5)).toBeNull();
		expect(delta(5, undefined)).toBeNull();
		expect(perSecond(0, 10, 5)).toBe(2);
		expect(perSecond(0, 10, 0)).toBeNull();
		expect(perSecond(0, 10, -1)).toBeNull();
	});
});

describe("HardwareCollector rates", () => {
	test("the first round gives no threads, no rates and no counter values", async () => {
		const c = new HardwareCollector({ hardware: driver([reading(0)]) });
		const { live, values } = await c.round();
		expect(live.threads).toEqual([]);
		expect(live.memory.swapInPps).toBeNull();
		expect(live.disks[0]).toMatchObject({
			name: "sda",
			readBps: null,
			iops: null,
			busyPct: null,
		});
		expect(live.nfs[0]).toMatchObject({
			mount: "movies",
			readBps: null,
			latencyMs: null,
		});
		expect(live.network.tcpRetransPs).toBeNull();
		// levels are known at once
		expect(values.get("cpu.temp.tctl")).toBe(55.75);
		expect(values.get("gpu.busy")).toBe(3);
		expect(values.has("cpu.thread.0.usage")).toBe(false);
		expect(values.has("disk.sda.read.bps")).toBe(false);
		expect(values.has("mem.swapin.pps")).toBe(false);
		expect(live.temps.map((t) => t.name)).toEqual(["Tctl", "amdgpu edge"]);
		expect(live.temps[1]?.highCelsius).toBe(90);
	});

	test("usage percent per thread from two readings, 12 threads with their cores and clocks", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
		});
		await c.round();
		const { live, values } = await c.round();
		expect(live.threads).toHaveLength(12);
		expect(live.threads[3]).toEqual({
			id: 3,
			core: 2,
			usagePct: 25,
			mhz: 2300,
			idleSharePct: 50,
		});
		expect(values.get("cpu.thread.11.usage")).toBe(25);
		expect(values.get("cpu.thread.11.mhz")).toBe(3100);
		expect(values.get("cpu.thread.11.c3")).toBe(50);
		expect(HardwareLive.safeParse(live).success).toBe(true);
	});

	test("a zero total delta gives no usage for that thread and the others stay", async () => {
		const a = reading(0);
		const b = reading(5);
		const t4 = b.threads[4] as RawThread;
		b.threads[4] = {
			...t4,
			total: (a.threads[4] as RawThread).total,
			busy: (a.threads[4] as RawThread).busy,
		};
		const c = new HardwareCollector({ hardware: driver([a, b]) });
		await c.round();
		const { live, values } = await c.round();
		expect(live.threads.map((t) => t.id)).not.toContain(4);
		expect(live.threads).toHaveLength(11);
		expect(values.has("cpu.thread.4.usage")).toBe(false);
	});

	test("usage never leaves 0..100 even when the counters are odd", async () => {
		const a = reading(0);
		const b = reading(5);
		b.threads[0] = {
			...(b.threads[0] as RawThread),
			busy: (a.threads[0] as RawThread).busy + 9999,
		};
		const c = new HardwareCollector({ hardware: driver([a, b]) });
		await c.round();
		expect((await c.round()).live.threads[0]?.usagePct).toBe(100);
	});

	test("a counter that decreased gives no rate for that series that round and the next round recovers", async () => {
		const a = reading(10);
		const reboot = reading(5); // everything is lower: the machine rebooted
		reboot.at = a.at + 5000;
		const after = reading(10);
		after.at = a.at + 10_000;
		const c = new HardwareCollector({ hardware: driver([a, reboot, after]) });
		await c.round();
		const second = await c.round();
		expect(second.live.threads).toEqual([]);
		expect(second.live.memory.swapInPps).toBeNull();
		expect(second.live.disks[0]?.readBps).toBeNull();
		expect(second.live.nfs[0]?.readBps).toBeNull();
		expect(second.live.network.tcpRetransPs).toBeNull();
		expect(
			[...second.values.keys()].some(
				(k) => k.includes(".read.bps") || k.includes("thread"),
			),
		).toBe(false);
		// the reading after the "reboot" is the new baseline
		const third = await c.round();
		expect(third.live.threads).toHaveLength(12);
		expect(third.live.memory.swapInPps).toBeCloseTo(10);
		expect(third.live.disks[0]?.readBps).toBeCloseTo(1_000_000);
	});

	test("idle share is the deepest state time over wall time, clamped to 0..100", async () => {
		const a = reading(0);
		const b = reading(5);
		b.threads[1] = {
			...(b.threads[1] as RawThread),
			deepIdleUs: 99_000_000_000,
		};
		b.threads[2] = { ...(b.threads[2] as RawThread), deepIdleUs: null };
		const c = new HardwareCollector({ hardware: driver([a, b]) });
		await c.round();
		const { live, values } = await c.round();
		expect(live.threads[0]?.idleSharePct).toBe(50);
		expect(live.threads[1]?.idleSharePct).toBe(100);
		expect(live.threads[2]?.idleSharePct).toBeNull();
		expect(values.has("cpu.thread.2.c3")).toBe(false);
	});

	test("a null clock leaves the mhz series out", async () => {
		const b = reading(5);
		b.threads[0] = { ...(b.threads[0] as RawThread), mhz: null };
		const c = new HardwareCollector({ hardware: driver([reading(0), b]) });
		await c.round();
		const { live, values } = await c.round();
		expect(live.threads[0]?.mhz).toBeNull();
		expect(values.has("cpu.thread.0.mhz")).toBe(false);
		expect(values.has("cpu.thread.1.mhz")).toBe(true);
	});

	test("an irregular interval (7 s then 31 s) uses the real elapsed time", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(7), reading(38)]),
		});
		await c.round();
		const second = await c.round();
		const third = await c.round();
		expect(second.live.disks[0]?.readBps).toBeCloseTo(1_000_000);
		expect(third.live.disks[0]?.readBps).toBeCloseTo(1_000_000);
		expect(third.live.memory.swapInPps).toBeCloseTo(10);
		expect(third.live.disks[0]?.busyPct).toBeCloseTo(25);
	});

	test("a zero or negative elapsed time gives no rates", async () => {
		const same = reading(5);
		const back = reading(3);
		const c = new HardwareCollector({
			hardware: driver([reading(5), same, back]),
		});
		await c.round();
		for (let i = 0; i < 2; i += 1) {
			const { live } = await c.round();
			expect(live.threads).toEqual([]);
			expect(live.disks[0]?.readBps).toBeNull();
			expect(live.memory.swapInPps).toBeNull();
		}
	});

	test("GPU values pass through as series, vram and gtt are bytes", async () => {
		const c = new HardwareCollector({ hardware: driver([reading(0)]) });
		const { live, values } = await c.round();
		expect(live.gpu).toEqual({
			busyPct: 3,
			mhz: 400,
			vramUsed: 100,
			vramTotal: 512,
			gttUsed: 10,
			gttTotal: 1000,
		});
		expect(live.power.gpuW).toBe(17);
		for (const [name, v] of [
			["gpu.busy", 3],
			["gpu.mhz", 400],
			["gpu.temp", 44],
			["gpu.power.w", 17],
			["gpu.vram.used", 100],
			["gpu.gtt.used", 10],
		] as const)
			expect(values.get(name)).toBe(v);
	});

	test("a machine without a GPU has none and no gpu series", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0, { gpu: null })]),
		});
		const { live, values } = await c.round();
		expect(live.gpu).toBeNull();
		expect(live.power.gpuW).toBeNull();
		expect([...values.keys()].some((k) => k.startsWith("gpu."))).toBe(false);
	});

	test("swap in and out in pages a second, major faults a second, dirty bytes, oom kills in live only", async () => {
		const b = reading(5);
		b.memory.oomKills = 2;
		const c = new HardwareCollector({ hardware: driver([reading(0), b]) });
		await c.round();
		const { live, values } = await c.round();
		expect(live.memory).toEqual({
			swapInPps: 10,
			swapOutPps: 20,
			majFaultPs: 5,
			dirtyBytes: 4096,
			oomKills: 2,
		});
		expect(values.get("mem.swapin.pps")).toBe(10);
		expect(values.get("mem.swapout.pps")).toBe(20);
		expect(values.get("mem.majfault.ps")).toBe(5);
		expect(values.get("mem.dirty")).toBe(4096);
		expect([...values.keys()].some((k) => k.includes("oom"))).toBe(false);
	});

	test("disk bytes, IOPS and busy percent (clamped to 100)", async () => {
		const b = reading(5);
		(b.disks[0] as { busyMs: number }).busyMs = 99_999_999;
		const c = new HardwareCollector({ hardware: driver([reading(0), b]) });
		await c.round();
		const { live, values } = await c.round();
		expect(live.disks[0]).toEqual({
			name: "sda",
			readBps: 1_000_000,
			writeBps: 500_000,
			iops: 100,
			busyPct: 100,
		});
		expect(values.get("disk.sda.busy")).toBe(100);
		expect(values.get("disk.sda.iops")).toBe(100);
	});

	test("the live lists show every disk and mount, the saved series only the first 8 of each; temperatures are cut to 32 of 80 characters", async () => {
		const disks = Array.from({ length: 12 }, (_, i) => ({
			name: `sd${i}`,
			readBytes: 0,
			writeBytes: 0,
			ios: 0,
			busyMs: 0,
		}));
		const nfs = Array.from({ length: 12 }, (_, i) => ({
			name: `m${i}`,
			readBytes: 0,
			writeBytes: 0,
			requests: 0,
			rttMs: 0,
		}));
		const temps = Array.from({ length: 40 }, (_, i) => ({
			chip: "c".repeat(40),
			label: `${i}${"l".repeat(100)}`,
			celsius: 40,
			highCelsius: null,
		}));
		const c = new HardwareCollector({
			hardware: driver([
				reading(0, { disks, nfs, temps }),
				reading(5, { disks, nfs, temps }),
			]),
		});
		await c.round();
		const { live, values } = await c.round();
		expect(live.disks).toHaveLength(12);
		expect(live.nfs).toHaveLength(12);
		expect(live.temps).toHaveLength(32);
		expect(Math.max(...live.temps.map((t) => t.name.length))).toBe(80);
		const names = [...values.keys()];
		expect(names.filter((n) => n.startsWith("disk."))).toHaveLength(8 * 4);
		expect(names.filter((n) => n.startsWith("nfs."))).toHaveLength(8 * 2);
		expect(values.has("disk.sd7.busy")).toBe(true);
		expect(values.has("disk.sd8.busy")).toBe(false);
		expect(values.has("nfs.m7.read.bps")).toBe(true);
		expect(values.has("nfs.m8.read.bps")).toBe(false);
	});

	test("the other mount points of a share that reports shared counters are carried to the live reading", async () => {
		const withAlso = (t: number) =>
			reading(t, {
				nfs: [
					{
						name: "docker",
						readBytes: t,
						writeBytes: 0,
						requests: 0,
						rttMs: 0,
						also: ["/mnt/neo/nas", "/var/lib/neonotesnas"],
					},
					{
						name: "movies",
						readBytes: t,
						writeBytes: 0,
						requests: 0,
						rttMs: 0,
					},
				],
			});
		const c = new HardwareCollector({
			hardware: driver([withAlso(0), withAlso(5)]),
		});
		await c.round();
		const { live } = await c.round();
		expect(live.nfs[0]?.also).toEqual(["/mnt/neo/nas", "/var/lib/neonotesnas"]);
		expect(live.nfs[1]).not.toHaveProperty("also");
		expect(HardwareLive.safeParse(live).success).toBe(true);
	});

	test("NFS bytes a second and latency = round-trip delta over request delta", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
		});
		await c.round();
		const { live, values } = await c.round();
		expect(live.nfs[0]).toEqual({
			mount: "movies",
			readBps: 2_000_000,
			writeBps: 0,
			latencyMs: 6,
		});
		expect(values.get("nfs.movies.latency.ms")).toBe(6);
		expect(values.get("nfs.movies.write.bps")).toBe(0);
	});

	test("NFS latency is null and no series when there were no requests", async () => {
		const a = reading(0);
		const b = reading(5);
		const m = b.nfs[0] as { requests: number; rttMs: number };
		m.requests = (a.nfs[0] as { requests: number }).requests;
		m.rttMs = (a.nfs[0] as { rttMs: number }).rttMs;
		const c = new HardwareCollector({ hardware: driver([a, b]) });
		await c.round();
		const { live, values } = await c.round();
		expect(live.nfs[0]?.latencyMs).toBeNull();
		expect(values.has("nfs.movies.latency.ms")).toBe(false);
		expect(values.get("nfs.movies.read.bps")).toBe(2_000_000);
	});

	test("a new mount has no rate in its first round", async () => {
		const b = reading(5);
		b.nfs.push({
			name: "nas",
			readBytes: 5,
			writeBytes: 5,
			requests: 5,
			rttMs: 5,
		});
		const c = new HardwareCollector({ hardware: driver([reading(0), b]) });
		await c.round();
		const { live } = await c.round();
		expect(live.nfs.map((m) => m.mount)).toEqual(["movies", "nas"]);
		expect(live.nfs[1]).toEqual({
			mount: "nas",
			readBps: null,
			writeBps: null,
			latencyMs: null,
		});
	});

	test("TCP retransmits and errors a second, connections, conntrack and open files", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
		});
		await c.round();
		const { live, values } = await c.round();
		expect(live.network).toEqual({
			tcpRetransPs: 2,
			tcpErrorsPs: 1,
			established: 6,
			conntrack: 148,
			conntrackMax: 262144,
			openFiles: 2688,
		});
		expect(values.get("net.tcp.retrans.ps")).toBe(2);
		expect(values.get("net.conntrack")).toBe(148);
		expect(values.get("sys.files")).toBe(2688);
	});

	test("no more than 32 disks and 64 mounts are listed", async () => {
		const many = reading(0);
		many.disks = Array.from({ length: 40 }, (_, i) => ({
			name: `d${i}`,
			readBytes: 0,
			writeBytes: 0,
			ios: 0,
			busyMs: 0,
		}));
		many.nfs = Array.from({ length: 80 }, (_, i) => ({
			name: `m${i}`,
			readBytes: 0,
			writeBytes: 0,
			requests: 0,
			rttMs: 0,
		}));
		const { live } = await new HardwareCollector({
			hardware: driver([many]),
		}).round();
		expect(live.disks).toHaveLength(32);
		expect(live.nfs).toHaveLength(64);
		expect(HardwareLive.safeParse(live).success).toBe(true);
	});
});

describe("series names", () => {
	test("are exactly those of the spec for the NUC", async () => {
		const clk = clock();
		const h = helper([
			energy(1_000_000, 500_000),
			energy(11_000_000, 5_500_000),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		const { values } = await c.round();
		const expected = [
			...Array.from({ length: 12 }, (_, i) => [
				`cpu.thread.${i}.usage`,
				`cpu.thread.${i}.mhz`,
				`cpu.thread.${i}.c3`,
			]).flat(),
			"cpu.temp.tctl",
			"power.package.w",
			"power.core.w",
			"gpu.busy",
			"gpu.mhz",
			"gpu.temp",
			"gpu.power.w",
			"gpu.vram.used",
			"gpu.gtt.used",
			"mem.swapin.pps",
			"mem.swapout.pps",
			"mem.majfault.ps",
			"mem.dirty",
			"disk.sda.read.bps",
			"disk.sda.write.bps",
			"disk.sda.iops",
			"disk.sda.busy",
			"nfs.movies.read.bps",
			"nfs.movies.write.bps",
			"nfs.movies.latency.ms",
			"net.tcp.retrans.ps",
			"net.conntrack",
			"sys.files",
		];
		expect([...values.keys()].sort()).toEqual([...expected].sort());
		expect(values.size).toBe(59);
		for (const name of values.keys())
			expect(HardwareSeriesName.safeParse(name).success, name).toBe(true);
	});

	test("the series that matter come first and the threads last, so a series cap trims threads", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
		});
		await c.round();
		const names = [...(await c.round()).values.keys()];
		expect(names[0]).toBe("cpu.temp.tctl");
		const firstThread = names.findIndex((n) => n.startsWith("cpu.thread."));
		expect(
			names.slice(0, firstThread).some((n) => n.startsWith("cpu.thread.")),
		).toBe(false);
		expect(
			names.slice(firstThread).every((n) => n.startsWith("cpu.thread.")),
		).toBe(true);
	});

	test("every value is a finite number", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
		});
		await c.round();
		for (const v of (await c.round()).values.values())
			expect(Number.isFinite(v)).toBe(true);
	});
});

describe("power", () => {
	test("watts from the energy delta over the elapsed time", async () => {
		const clk = clock();
		const h = helper([
			energy(1_000_000, 500_000),
			energy(11_000_000, 5_500_000),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		const first = await c.round();
		expect(first.live.power).toMatchObject({ packageW: null, coreW: null });
		expect(first.sources.power).toEqual(OK);
		clk.now += 5000;
		const second = await c.round();
		// 10 J in 5 s = 2 W; 5 J in 5 s = 1 W
		expect(second.live.power).toEqual({ packageW: 2, coreW: 1, gpuW: 17 });
		expect(second.values.get("power.package.w")).toBe(2);
		expect(second.values.get("power.core.w")).toBe(1);
	});

	test("a RAPL counter that wrapped at rangeUj gives the watts across the wrap", async () => {
		const clk = clock();
		const range = 100_000_000;
		// 4 J before the wrap, 6 J after it: 10 J in 5 s = 2 W
		const h = helper([
			energy(range - 4_000_000, range - 4_000_000, range),
			energy(6_000_000, 6_000_000, range),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		const { live } = await c.round();
		expect(live.power.packageW).toBeCloseTo(2);
		expect(live.power.coreW).toBeCloseTo(2);
	});

	test("a RAPL reset that would mean an absurd power is dropped", async () => {
		const clk = clock();
		const range = 65_532_610_987;
		// a counter from 10 kJ down to 1 kJ after a reboot: across the "wrap" that is 56 kJ in 5 s, 11 kW
		const h = helper([
			energy(10_000_000_000, 10_000_000_000, range),
			energy(1_000_000_000, 1_000_000_000, range),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		const second = await c.round();
		expect(second.live.power.packageW).toBeNull();
		expect(second.values.has("power.package.w")).toBe(false);
		expect(second.sources.power).toEqual(OK);
	});

	test("after a reset the next reading is a good baseline again", async () => {
		const clk = clock();
		const range = 65_532_610_987;
		const h = helper([
			energy(10_000_000_000, 10_000_000_000, range),
			energy(1_000_000_000, 1_000_000_000, range),
			energy(1_010_000_000, 1_010_000_000, range),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5), reading(10)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		expect((await c.round()).live.power.packageW).toBeNull();
		clk.now += 5000;
		// 10 J in 5 s from the reading after the reset
		expect((await c.round()).live.power.packageW).toBeCloseTo(2);
	});

	test("an irregular interval uses the clock of the power readings", async () => {
		const clk = clock();
		const h = helper([
			energy(0, 0),
			energy(70_000_000, 0),
			energy(70_000_000 + 310_000_000, 0),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(7), reading(38)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 7000;
		expect((await c.round()).live.power.packageW).toBeCloseTo(10);
		clk.now += 31_000;
		expect((await c.round()).live.power.packageW).toBeCloseTo(10);
	});

	test("two readings with the same time give no watts", async () => {
		const clk = clock();
		const h = helper([energy(0, 0), energy(10_000_000, 0)]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		expect((await c.round()).live.power.packageW).toBeNull();
	});

	test("a domain that is new or missing in one reading has no watts", async () => {
		const clk = clock();
		const h = helper([
			{ domains: [{ name: "package-0", energyUj: 0, rangeUj: 1e11 }] },
			energy(10_000_000, 5_000_000),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		const { live } = await c.round();
		expect(live.power.packageW).toBe(2);
		expect(live.power.coreW).toBeNull();
	});

	test("two packages add up", async () => {
		const clk = clock();
		const two = (a: number, b: number): PowerReadResult => ({
			domains: [
				{ name: "package-0", energyUj: a, rangeUj: 1e12 },
				{ name: "package-1", energyUj: b, rangeUj: 1e12 },
			],
		});
		const h = helper([two(0, 0), two(10_000_000, 20_000_000)]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		expect((await c.round()).live.power.packageW).toBe(6);
	});

	test("power.read failure (busy, old helper, anything) sets sources.power with a fixed sentence, the other series continue", async () => {
		for (const [error, text] of [
			[
				new NeoError(
					"UNAVAILABLE",
					"/sys/class/powercap/intel-rapl:0 secret path",
				),
				/could not give a power reading/,
			],
			[
				new NeoError("INVALID", "Unknown operation"),
				/older than the Hardware tab/,
			],
			[
				new Error("EACCES /sys/class/powercap/x"),
				/could not give a power reading/,
			],
		] as const) {
			const h = helper([error]);
			const c = new HardwareCollector({
				hardware: driver([reading(0), reading(5)]),
				helper: h,
			});
			await c.round();
			const { live, values, sources } = await c.round();
			expect(sources.power?.ok).toBe(false);
			expect(sources.power?.reason).toMatch(text);
			expect(JSON.stringify(sources)).not.toMatch(
				/sys\/class|secret|EACCES|Unknown operation/,
			);
			expect(live.power.packageW).toBeNull();
			expect(live.threads).toHaveLength(12);
			expect(values.has("power.package.w")).toBe(false);
			expect(values.has("cpu.temp.tctl")).toBe(true);
		}
	});

	test("with no power counters (a container) the source says so", async () => {
		const h = helper([{ domains: [] }]);
		const c = new HardwareCollector({
			hardware: driver([reading(0)]),
			helper: h,
		});
		const { sources } = await c.round();
		expect(sources.power).toEqual({
			ok: false,
			reason: expect.stringMatching(/no power counters/),
		});
	});

	test("a round makes one helper call, power.read itself: no ping first", async () => {
		const up = helper([energy(0, 0)]);
		const c = new HardwareCollector({
			hardware: driver([reading(0)]),
			helper: up,
		});
		await c.round();
		await c.round();
		await c.round();
		expect(up.calls).toBe(3);
		expect(up.availableChecks).toBe(0);
	});

	test("without a helper at all nothing is asked and the source says the helper is missing", async () => {
		const none = new HardwareCollector({ hardware: driver([reading(0)]) });
		const { sources } = await none.round();
		expect(sources.power).toEqual({
			ok: false,
			reason: expect.stringMatching(/root helper/),
		});
	});

	describe("a power source that cannot answer is not asked again every round", () => {
		const down = () =>
			new NeoError(
				"UNAVAILABLE",
				"neo-helper is not running (sudo systemctl status neo-helper.socket)",
			);
		const cases: [string, PowerReadResult | Error, RegExp][] = [
			["the helper is not running", down(), /root helper.*not running/],
			["there are no power counters", { domains: [] }, /no power counters/],
			[
				"the helper is older than the tab",
				new NeoError("INVALID", "Unknown operation"),
				/older than the Hardware tab/,
			],
			[
				"the counters cannot be read",
				new NeoError("UNAVAILABLE", POWER_UNREADABLE_MESSAGE),
				/could not read the power counters/,
			],
		];
		test.each(cases)(
			"%s: one call, then none for five minutes, then one again",
			async (_label, answer, text) => {
				const clk = clock();
				const h = helper([answer]);
				const c = new HardwareCollector({
					hardware: driver([reading(0)]),
					helper: h,
					clock: clk.fn,
				});
				const first = await c.round();
				expect(first.sources.power?.ok).toBe(false);
				expect(first.sources.power?.reason).toMatch(text);
				expect(h.calls).toBe(1);
				for (let i = 0; i < 9; i += 1) {
					clk.now += 30_000;
					const again = await c.round();
					expect(again.sources.power).toEqual(first.sources.power);
				}
				expect(h.calls).toBe(1);
				clk.now += 5 * 60_000;
				await c.round();
				expect(h.calls).toBe(2);
			},
		);

		test("a failure that may pass (a refused or timed out call) is asked again next round", async () => {
			const h = helper([new Error("timeout")]);
			const c = new HardwareCollector({
				hardware: driver([reading(0)]),
				helper: h,
			});
			await c.round();
			await c.round();
			expect(h.calls).toBe(2);
		});

		test("the power counters coming back after a retry gives watts again", async () => {
			const clk = clock();
			const h = helper([{ domains: [] }, energy(0, 0), energy(10_000_000, 0)]);
			const c = new HardwareCollector({
				hardware: driver([reading(0)]),
				helper: h,
				clock: clk.fn,
			});
			await c.round();
			clk.now += 5 * 60_000;
			expect((await c.round()).sources.power).toEqual(OK);
			clk.now += 5_000;
			expect((await c.round()).live.power.packageW).toBe(2);
		});
	});

	test("the sentence for an unreadable counter differs from the one for no counters, and names no path", async () => {
		const unreadable = new HardwareCollector({
			hardware: driver([reading(0)]),
			helper: helper([new NeoError("UNAVAILABLE", POWER_UNREADABLE_MESSAGE)]),
		});
		const none = new HardwareCollector({
			hardware: driver([reading(0)]),
			helper: helper([{ domains: [] }]),
		});
		const a = (await unreadable.round()).sources.power?.reason;
		const b = (await none.round()).sources.power?.reason;
		expect(a).not.toBe(b);
		expect(a).toMatch(
			/journal of neo-helper shows that each try failed, but not why/,
		);
		expect(a).not.toMatch(/no power counters/);
		expect(b).not.toMatch(/could not read/);
		expect(a).not.toMatch(/sys|energy_uj/);
	});

	test("two packages with a core domain each: nothing is overwritten, the core domains add up", async () => {
		const clk = clock();
		const two = (
			p0: number,
			c0: number,
			p1: number,
			c1: number,
		): PowerReadResult => ({
			domains: [
				{ name: "package-0", energyUj: p0, rangeUj: 1e12 },
				{ name: "core", energyUj: c0, rangeUj: 1e12 },
				{ name: "package-1", energyUj: p1, rangeUj: 1e12 },
				{ name: "core", energyUj: c1, rangeUj: 1e12 },
			],
		});
		const h = helper([
			two(0, 0, 0, 0),
			two(10_000_000, 5_000_000, 20_000_000, 15_000_000),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		const { live } = await c.round();
		// packages 2 W + 4 W; core domains 1 W + 3 W (package 1's core did not replace package 0's)
		expect(live.power.packageW).toBe(6);
		expect(live.power.coreW).toBe(4);
	});

	test("the time of a power reading is the middle of the call, not the moment the helper answered", async () => {
		const clk = clock();
		let n = 0;
		const slow = {
			async call() {
				n += 1;
				// the first call takes 4 s on the clock, the second 0 s: by the time of the answer the gap would read 6 s
				if (n === 1) clk.now += 4000;
				return (n === 1 ? energy(0, 0) : energy(10_000_000, 0)) as never;
			},
		};
		const c = new HardwareCollector({
			hardware: driver([reading(0)]),
			helper: slow as never,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 6000;
		// first reading in the middle of 0..4 s = 2 s; second at 10 s: 8 s apart, 10 J is 1.25 W (answer times: 4 s and 10 s, 1.67 W)
		expect((await c.round()).live.power.packageW).toBeCloseTo(1.25);
	});

	test("a RAPL reset that wraps into a power no CPU draws (over 600 W) is dropped", async () => {
		const clk = clock();
		const range = 65_532_610_987;
		// 63 kJ before the range, 1 kJ after: across the "wrap" that is 3.5 kJ in 5 s, 700 W
		const h = helper([
			energy(63_000_000_000, 63_000_000_000, range),
			energy(1_000_000_000, 1_000_000_000, range),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0), reading(5)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		expect((await c.round()).live.power.packageW).toBeNull();
	});

	test("a power failure between two good readings leaves the reading before it as the baseline", async () => {
		const clk = clock();
		const h = helper([
			energy(0, 0),
			new Error("busy"),
			energy(100_000_000, 0),
			energy(110_000_000, 0),
		]);
		const c = new HardwareCollector({
			hardware: driver([reading(0)]),
			helper: h,
			clock: clk.fn,
		});
		await c.round();
		clk.now += 5000;
		await c.round();
		clk.now += 5000;
		// the reading before the failure is still the baseline: 100 J in 10 s
		expect((await c.round()).live.power.packageW).toBeCloseTo(10);
		clk.now += 5000;
		expect((await c.round()).live.power.packageW).toBeCloseTo(2);
	});
});

describe("failures", () => {
	test("a failing driver sets every source to false with a reason and returns an empty live without throwing", async () => {
		const c = new HardwareCollector({
			hardware: driver([new Error("EIO /proc/stat")]),
			clock: () => T0,
		});
		const { live, values, sources } = await c.round();
		expect(live.threads).toEqual([]);
		expect(live.at).toBe(T0);
		expect(values.size).toBe(0);
		for (const [name, s] of Object.entries(sources)) {
			expect(s.ok, name).toBe(false);
			expect(s.reason, name).toMatch(/\S/);
		}
		expect(JSON.stringify(sources)).not.toMatch(/EIO|\/proc/);
		expect(HardwareLive.safeParse(live).success).toBe(true);
	});

	test("a driver that fails once keeps the baseline: the next good round has rates over the longer interval", async () => {
		const c = new HardwareCollector({
			hardware: driver([reading(0), new Error("x"), reading(10)]),
		});
		await c.round();
		await c.round();
		const { live } = await c.round();
		expect(live.disks[0]?.readBps).toBeCloseTo(1_000_000);
		expect(live.threads).toHaveLength(12);
	});

	test("the sources of the last round come with the facts, with the facts of the driver", async () => {
		const sources = {
			...SOURCES,
			gpu: { ok: false, reason: "No GPU with readable counters was found." },
		};
		const c = new HardwareCollector({
			hardware: driver([reading(0, { sources })]),
		});
		await c.round();
		const facts = await c.facts();
		expect(facts).toMatchObject({
			pstateMode: "active",
			governor: "powersave",
			boost: "on",
			energyProfile: "performance",
			threadCount: 12,
			coreCount: 6,
		});
		expect(facts.sources.gpu).toEqual({
			ok: false,
			reason: "No GPU with readable counters was found.",
		});
		expect(facts.sources.power?.ok).toBe(false);
	});

	test("facts never throw: a driver that cannot say gives nulls", async () => {
		const bad: HardwareDriver = {
			read: async () => reading(0),
			facts: async () => {
				throw new Error("nope");
			},
		};
		expect(
			await new HardwareCollector({ hardware: bad }).facts(),
		).toMatchObject({ pstateMode: null, threadCount: 0, sources: {} });
	});
});

describe("the processor's temperature series", () => {
	const saved = async (temps: RawHardware["temps"]) => {
		const c = new HardwareCollector({
			hardware: driver([reading(0, { temps })]),
		});
		return (await c.round()).values.get("cpu.temp.tctl");
	};

	test("is Tctl on AMD, whatever else there is", async () => {
		expect(
			await saved([
				{
					chip: "coretemp",
					label: "Package id 0",
					celsius: 61,
					highCelsius: null,
				},
				{ chip: "k10temp", label: "Tctl", celsius: 55, highCelsius: null },
			]),
		).toBe(55);
	});

	test("is the package sensor on Intel, and nothing where there is neither", async () => {
		expect(
			await saved([
				{ chip: "coretemp", label: "Core 0", celsius: 70, highCelsius: 100 },
				{
					chip: "coretemp",
					label: "Package id 0",
					celsius: 61,
					highCelsius: 100,
				},
			]),
		).toBe(61);
		expect(
			await saved([
				{ chip: "coretemp", label: "Core 0", celsius: 70, highCelsius: 100 },
			]),
		).toBeUndefined();
	});
});

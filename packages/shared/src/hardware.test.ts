import { describe, expect, test } from "vitest";
import { ActivitySources } from "./activity.js";
import {
	HARDWARE_SERIES_POINTS,
	HardwareFacts,
	HardwareLive,
	HardwareSeries,
	HardwareSeriesInput,
	PowerReadArgs,
	PowerReadResult,
	PriceSetting,
} from "./hardware.js";

describe("PowerReadArgs", () => {
	test("accepts the empty object", () => {
		expect(PowerReadArgs.safeParse({}).success).toBe(true);
	});

	test.each([
		{ path: "/etc/shadow" },
		{ domain: "intel-rapl:0" },
		{ file: "energy_uj" },
		{ extra: 1 },
	])("refuses any key: %j", (args) => {
		expect(PowerReadArgs.safeParse(args).success).toBe(false);
	});
});

describe("PowerReadResult", () => {
	const domain = {
		name: "package-0",
		energyUj: 12_345_678,
		rangeUj: 65_532_610_987,
	};

	test("accepts domains within the bounds", () => {
		expect(PowerReadResult.safeParse({ domains: [domain] }).success).toBe(true);
		expect(PowerReadResult.safeParse({ domains: [] }).success).toBe(true);
		expect(
			PowerReadResult.safeParse({
				domains: [{ ...domain, name: "x".repeat(40) }],
			}).success,
		).toBe(true);
	});

	test("refuses a domain name over 40 characters", () => {
		expect(
			PowerReadResult.safeParse({
				domains: [{ ...domain, name: "x".repeat(41) }],
			}).success,
		).toBe(false);
	});

	test("refuses a negative energy, a fractional energy and a range of zero", () => {
		for (const bad of [
			{ ...domain, energyUj: -1 },
			{ ...domain, energyUj: 1.5 },
			{ ...domain, rangeUj: 0 },
			{ ...domain, rangeUj: -5 },
			{ ...domain, energyUj: Number.NaN },
		])
			expect(PowerReadResult.safeParse({ domains: [bad] }).success).toBe(false);
	});

	test("refuses more than 8 domains", () => {
		expect(
			PowerReadResult.safeParse({ domains: Array(9).fill(domain) }).success,
		).toBe(false);
		expect(
			PowerReadResult.safeParse({ domains: Array(8).fill(domain) }).success,
		).toBe(true);
	});

	test("refuses an extra key in a domain or in the result (it can hold nothing but name, energy and range)", () => {
		expect(
			PowerReadResult.safeParse({
				domains: [{ ...domain, path: "/sys/class/powercap/x" }],
			}).success,
		).toBe(false);
		expect(
			PowerReadResult.safeParse({ domains: [domain], raw: "x" }).success,
		).toBe(false);
	});
});

describe("HardwareSeriesInput", () => {
	test("accepts dotted lower case names and a range", () => {
		expect(
			HardwareSeriesInput.safeParse({
				names: [
					"cpu.thread.0.usage",
					"disk.nvme0n1.read.bps",
					"nfs.a-b.latency.ms",
				],
				range: "1h",
			}).success,
		).toBe(true);
	});

	test.each([
		["no names", []],
		["33 names", Array.from({ length: 33 }, (_, i) => `a.${i}`)],
		["an upper case name", ["CPU.temp"]],
		["a slash", ["a/b"]],
		["a space", ["a b"]],
		["a newline", ["a\nb"]],
		["a quote", ["a'b"]],
		["an empty name", [""]],
		["121 characters", ["a".repeat(121)]],
	])("refuses %s", (_label, names) => {
		expect(HardwareSeriesInput.safeParse({ names, range: "1h" }).success).toBe(
			false,
		);
	});

	test("accepts 120 characters and 32 names", () => {
		expect(
			HardwareSeriesInput.safeParse({
				names: Array.from({ length: 32 }, () => "a".repeat(120)),
				range: "24h",
			}).success,
		).toBe(true);
	});

	test("refuses a range that is not an ActivityRange, and extra keys", () => {
		expect(
			HardwareSeriesInput.safeParse({ names: ["a"], range: "2h" }).success,
		).toBe(false);
		expect(
			HardwareSeriesInput.safeParse({ names: ["a"], range: "1h", tier: "m1" })
				.success,
		).toBe(false);
	});
});

describe("HardwareSeries", () => {
	test("bounds the points of a series", () => {
		const ok = [
			{
				name: "a",
				points: Array.from({ length: HARDWARE_SERIES_POINTS }, (_, i) => ({
					at: i,
					value: 1,
				})),
			},
		];
		expect(HardwareSeries.safeParse(ok).success).toBe(true);
		const tooMany = [
			{
				name: "a",
				points: Array.from({ length: HARDWARE_SERIES_POINTS + 1 }, (_, i) => ({
					at: i,
					value: 1,
				})),
			},
		];
		expect(HardwareSeries.safeParse(tooMany).success).toBe(false);
	});

	test("the bound holds the longest range (7 days at 5 minutes is 2,016 points)", () => {
		expect(HARDWARE_SERIES_POINTS).toBeGreaterThanOrEqual(2016);
	});
});

const live = {
	at: 1,
	threads: [{ id: 0, core: 0, usagePct: 5, mhz: 3000, idleSharePct: 40 }],
	temps: [{ name: "Tctl", celsius: 55.7, highCelsius: null }],
	power: { packageW: 12, coreW: 8, gpuW: 14 },
	gpu: {
		busyPct: 3,
		mhz: 400,
		vramUsed: 1,
		vramTotal: 2,
		gttUsed: 3,
		gttTotal: 4,
	},
	memory: {
		swapInPps: 0,
		swapOutPps: 0,
		majFaultPs: 1,
		dirtyBytes: 4096,
		oomKills: 0,
	},
	disks: [{ name: "sda", readBps: 1, writeBps: 2, iops: 3, busyPct: 4 }],
	nfs: [{ mount: "movies", readBps: 1, writeBps: 0, latencyMs: 1.5 }],
	network: {
		tcpRetransPs: 0,
		tcpErrorsPs: 0,
		established: 6,
		conntrack: 148,
		conntrackMax: 262144,
		openFiles: 2688,
	},
};

describe("HardwareLive", () => {
	test("parses a full reading", () => {
		expect(HardwareLive.safeParse(live).success).toBe(true);
	});

	test("parses a reading with every optional number null and no gpu", () => {
		const bare = {
			at: 1,
			threads: [{ id: 0, core: 0, usagePct: 0, mhz: null, idleSharePct: null }],
			temps: [],
			power: { packageW: null, coreW: null, gpuW: null },
			gpu: null,
			memory: {
				swapInPps: null,
				swapOutPps: null,
				majFaultPs: null,
				dirtyBytes: null,
				oomKills: null,
			},
			disks: [],
			nfs: [],
			network: {
				tcpRetransPs: null,
				tcpErrorsPs: null,
				established: null,
				conntrack: null,
				conntrackMax: null,
				openFiles: null,
			},
		};
		expect(HardwareLive.safeParse(bare).success).toBe(true);
	});

	test("bounds disks at 32 and nfs at 64", () => {
		const disk = live.disks[0];
		const mount = live.nfs[0];
		expect(
			HardwareLive.safeParse({ ...live, disks: Array(32).fill(disk) }).success,
		).toBe(true);
		expect(
			HardwareLive.safeParse({ ...live, disks: Array(33).fill(disk) }).success,
		).toBe(false);
		expect(
			HardwareLive.safeParse({ ...live, nfs: Array(64).fill(mount) }).success,
		).toBe(true);
		expect(
			HardwareLive.safeParse({ ...live, nfs: Array(65).fill(mount) }).success,
		).toBe(false);
	});

	test("refuses a usage above 100 percent and a negative rate", () => {
		expect(
			HardwareLive.safeParse({
				...live,
				threads: [{ ...live.threads[0], usagePct: 101 }],
			}).success,
		).toBe(false);
		expect(
			HardwareLive.safeParse({
				...live,
				disks: [{ ...live.disks[0], readBps: -1 }],
			}).success,
		).toBe(false);
	});
});

describe("HardwareFacts", () => {
	test("parses with all strings null", () => {
		expect(
			HardwareFacts.safeParse({
				pstateMode: null,
				governor: null,
				boost: null,
				energyProfile: null,
				cpuModel: null,
				threadCount: 0,
				coreCount: 0,
				sources: { cpu: { ok: false, reason: "No /proc/stat." } },
			}).success,
		).toBe(true);
	});
});

describe("PriceSetting", () => {
	test("bounds: perKwh 0..100, currency 1..5 characters, null allowed", () => {
		expect(PriceSetting.safeParse(null).success).toBe(true);
		expect(PriceSetting.safeParse({ perKwh: 0, currency: "€" }).success).toBe(
			true,
		);
		expect(
			PriceSetting.safeParse({ perKwh: 100, currency: "CHF" }).success,
		).toBe(true);
		for (const bad of [
			{ perKwh: -0.01, currency: "EUR" },
			{ perKwh: 100.01, currency: "EUR" },
			{ perKwh: 0.3, currency: "" },
			{ perKwh: 0.3, currency: "ABCDEF" },
			{ perKwh: Number.NaN, currency: "EUR" },
		])
			expect(PriceSetting.safeParse(bad).success).toBe(false);
	});

	test("PriceSetting refuses a currency with control characters or white space", () => {
		for (const currency of ["E\u0000R", "a\nb", "EU R", " ", "‮RUE", "\t"])
			expect(PriceSetting.safeParse({ perKwh: 1, currency }).success).toBe(
				false,
			);
		expect(PriceSetting.safeParse({ perKwh: 1, currency: "kr" }).success).toBe(
			true,
		);
	});
});

describe("ActivitySources", () => {
	test("accepts the optional hardware entry and works without it", () => {
		const base = {
			cgroups: { ok: true, reason: null },
			docker: { ok: true, reason: null },
			libvirt: { ok: true, reason: null },
		};
		expect(ActivitySources.safeParse(base).success).toBe(true);
		expect(
			ActivitySources.parse({
				...base,
				hardware: { ok: false, reason: "No sensors." },
			}).hardware,
		).toEqual({ ok: false, reason: "No sensors." });
	});
});

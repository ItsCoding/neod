import { describe, expect, it } from "vitest";
import { reading, T0 } from "./fixtures";
import {
	alignLines,
	averageOf,
	chunkNames,
	integrateKwh,
	liveSeries,
} from "./series";

const byName = (s: ReturnType<typeof liveSeries>) =>
	new Map(s.map((l) => [l.name, l.points]));

describe("liveSeries", () => {
	it("turns readings into the series names of the spec (threads, temperature, power, gpu, memory, disk, nfs, network)", () => {
		const s = byName(liveSeries([reading(0), reading(1)]));
		expect(s.get("cpu.thread.3.usage")?.map((p) => p.value)).toEqual([25, 25]);
		expect(s.get("cpu.thread.3.mhz")?.[0]?.value).toBe(2300);
		expect(s.get("cpu.thread.3.c3")?.[0]?.value).toBe(43);
		expect(s.get("cpu.temp.tctl")?.map((p) => p.value)).toEqual([62, 63]);
		expect(s.get("power.package.w")?.[1]?.value).toBe(21);
		expect(s.get("power.core.w")?.[0]?.value).toBe(12);
		expect(s.get("gpu.busy")?.[0]?.value).toBe(6);
		expect(s.get("gpu.mhz")?.[0]?.value).toBe(800);
		expect(s.get("gpu.temp")?.[0]?.value).toBe(49);
		expect(s.get("gpu.power.w")?.[0]?.value).toBe(18);
		expect(s.get("gpu.vram.used")?.[0]?.value).toBe(256 * 1e6);
		expect(s.get("gpu.gtt.used")?.[0]?.value).toBe(12 * 1e6);
		expect(s.get("mem.swapin.pps")?.[0]?.value).toBe(2);
		expect(s.get("mem.swapout.pps")?.[0]?.value).toBe(3);
		expect(s.get("mem.majfault.ps")?.[0]?.value).toBe(5);
		expect(s.get("mem.dirty")?.[0]?.value).toBe(400 * 1024);
		expect(s.get("disk.sda.read.bps")?.[0]?.value).toBe(2 * 1e6);
		expect(s.get("disk.sda.write.bps")?.[0]?.value).toBe(1e6);
		expect(s.get("disk.sda.iops")?.[0]?.value).toBe(120);
		expect(s.get("disk.sda.busy")?.[0]?.value).toBe(8);
		expect(s.get("nfs.movies.read.bps")?.[0]?.value).toBe(20 * 1e6);
		expect(s.get("nfs.movies.write.bps")?.[0]?.value).toBe(0);
		expect(s.get("nfs.movies.latency.ms")?.[0]?.value).toBe(6);
		expect(s.get("net.tcp.retrans.ps")?.[0]?.value).toBe(0.3);
		expect(s.get("net.conntrack")?.[0]?.value).toBe(164);
		expect(s.get("sys.files")?.[0]?.value).toBe(2700);
		expect(s.get("cpu.thread.0.usage")?.[1]?.at).toBe(T0 + 5000);
	});

	it("leaves out a value that is null and a source that is missing", () => {
		const s = byName(
			liveSeries([
				reading(0, {
					gpu: null,
					power: { packageW: null, coreW: null, gpuW: null },
					temps: [],
					nfs: [{ mount: "movies", readBps: 1, writeBps: 1, latencyMs: null }],
				}),
			]),
		);
		expect(s.has("gpu.busy")).toBe(false);
		expect(s.has("gpu.temp")).toBe(false);
		expect(s.has("gpu.power.w")).toBe(false);
		expect(s.has("power.package.w")).toBe(false);
		expect(s.has("cpu.temp.tctl")).toBe(false);
		expect(s.has("nfs.movies.latency.ms")).toBe(false);
		expect(s.has("nfs.movies.read.bps")).toBe(true);
	});
});

describe("chunkNames", () => {
	it("splits at 32 names and keeps the order", () => {
		const names = Array.from({ length: 70 }, (_, i) => `n${i}`);
		const chunks = chunkNames(names);
		expect(chunks.map((c) => c.length)).toEqual([32, 32, 6]);
		expect(chunks.flat()).toEqual(names);
		expect(chunkNames([])).toEqual([]);
	});
});

describe("alignLines", () => {
	it("puts lines with different times on one time axis with nulls for gaps", () => {
		const aligned = alignLines([
			{
				name: "a",
				points: [
					{ at: 1, value: 10 },
					{ at: 3, value: 30 },
				],
			},
			{
				name: "b",
				points: [
					{ at: 2, value: 20 },
					{ at: 3, value: 31 },
				],
			},
		]);
		expect(aligned.times).toEqual([1, 2, 3]);
		expect(aligned.data.get("a")).toEqual([10, null, 30]);
		expect(aligned.data.get("b")).toEqual([null, 20, 31]);
	});
});

describe("averageOf", () => {
	it("gives the mean of the lines at each time and ignores a line that has no point there", () => {
		const avg = averageOf(
			[
				{
					name: "a",
					points: [
						{ at: 1, value: 10 },
						{ at: 2, value: 20 },
					],
				},
				{ name: "b", points: [{ at: 1, value: 30 }] },
			],
			"avg",
		);
		expect(avg.name).toBe("avg");
		expect(avg.points).toEqual([
			{ at: 1, value: 20 },
			{ at: 2, value: 20 },
		]);
		expect(averageOf([], "avg").points).toEqual([]);
	});
});

describe("integrateKwh", () => {
	const H = 3_600_000;
	it("integrates watts over time with the trapezoid rule", () => {
		// 100 W for one hour is 0.1 kWh; the ramp 0 to 200 W over an hour is 0.1 kWh as well
		expect(
			integrateKwh(
				[0, 1, 2, 3].map((i) => ({ at: i * 20 * 60_000, value: 100 })),
			),
		).toBeCloseTo(0.1, 6);
		expect(
			integrateKwh([
				{ at: 0, value: 0 },
				{ at: H, value: 200 },
			]),
		).toBeCloseTo(0.1, 6);
	});

	it("skips a gap longer than three times the usual step", () => {
		const minute = 60_000;
		const kwh = integrateKwh([
			{ at: 0, value: 60 },
			{ at: minute, value: 60 },
			{ at: 2 * minute, value: 60 },
			// the collector was down for ten hours: nobody knows what the CPU drew
			{ at: 2 * minute + 10 * H, value: 60 },
			{ at: 3 * minute + 10 * H, value: 60 },
		]);
		expect(kwh).toBeCloseTo((60 * (3 / 60)) / 1000, 6);
	});

	it("gives null for fewer than two points", () => {
		expect(integrateKwh([])).toBeNull();
		expect(integrateKwh([{ at: 1, value: 5 }])).toBeNull();
	});
});

describe("liveSeries and the processor's temperature", () => {
	const names = (temps: { name: string; celsius: number }[]) =>
		liveSeries([
			reading(0, {
				temps: temps.map((t) => ({ ...t, highCelsius: null })),
			}),
		]).find((l) => l.name === "cpu.temp.tctl")?.points[0]?.value;

	it("is Tctl on AMD and the package sensor on Intel", () => {
		expect(
			names([
				{ name: "coretemp Package id 0", celsius: 61 },
				{ name: "Tctl", celsius: 55 },
			]),
		).toBe(55);
		expect(
			names([
				{ name: "coretemp Core 0", celsius: 70 },
				{ name: "coretemp Package id 0", celsius: 61 },
			]),
		).toBe(61);
		expect(names([{ name: "coretemp Core 0", celsius: 70 }])).toBeUndefined();
	});
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostSample } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	diskUsed,
	parseMemory,
	readCounters,
	readHostSample,
	readTemperature,
} from "./proc.js";

const cleanup: string[] = [];
afterEach(async () => {
	for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true });
});

/** A sys/class/thermal tree with one zone per [index, type, millidegrees] entry. */
async function thermalRoot(
	zones: Array<[number, string | undefined, number]>,
): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "neo-thermal-"));
	cleanup.push(root);
	for (const [index, type, millidegrees] of zones) {
		const dir = join(root, "sys/class/thermal", `thermal_zone${index}`);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "temp"), `${millidegrees}\n`);
		if (type !== undefined) await writeFile(join(dir, "type"), `${type}\n`);
	}
	return root;
}

const before = fileURLToPath(
	new URL("../../test/fixtures/proc/t0", import.meta.url),
);
const after = fileURLToPath(
	new URL("../../test/fixtures/proc/t1", import.meta.url),
);
// A bridge (br0) over the NIC (eth0), and a VM tap (vnet0): only eth0 has a device.
const physical = fileURLToPath(
	new URL("../../test/fixtures/net", import.meta.url),
);

describe("readCounters", () => {
	test("counts only physical interfaces, not bridges or VM taps", async () => {
		const counters = await readCounters(physical);
		expect(Object.keys(counters.net)).toEqual(["eth0"]);
		expect(counters.net.eth0).toEqual({ rx: 6_000_000, tx: 2_000_000 });
	});
});

describe("parseMemory", () => {
	const meminfo = [
		"MemTotal:       31250000 kB",
		"MemFree:         9000000 kB",
		"MemAvailable:   20000000 kB",
		"Buffers:         1000000 kB",
		"Cached:          5000000 kB",
	].join("\n");

	test("used is total minus MemAvailable", () => {
		expect(parseMemory(meminfo)).toEqual({
			total: 32_000_000_000,
			used: 11_520_000_000,
			cache: 6_144_000_000,
		});
	});

	test("falls back to free, buffers and cache when MemAvailable is missing", () => {
		const legacy = meminfo.replace(/^MemAvailable:.*\n/m, "");
		expect(parseMemory(legacy).used).toBe(16_640_000_000);
	});
});

describe("diskUsed", () => {
	// 4 KiB blocks: 1000 in total, 300 free to root, 250 free to users (the 50 in between is the root reserve).
	const stats = { blocks: 1000, bfree: 300, bavail: 250, bsize: 4096 };

	test("counts everything not free to root, so it matches df's Used column", () => {
		// The old formula, blocks minus bavail, would give 750 blocks here.
		expect(diskUsed(stats)).toBe(700 * 4096);
	});
});

describe("readTemperature", () => {
	test("prefers the package sensor over a hotter zone", async () => {
		const root = await thermalRoot([
			[2, "acpitz", 61_000],
			[10, "x86_pkg_temp", 54_123],
		]);
		expect(await readTemperature(root)).toBe(54);
	});

	test("without a package sensor takes the hottest zone, rounded to whole degrees", async () => {
		const root = await thermalRoot([
			[2, undefined, 40_500],
			[10, undefined, 47_600],
		]);
		expect(await readTemperature(root)).toBe(48);
	});

	test("among several package sensors the lowest-numbered zone wins", async () => {
		const root = await thermalRoot([
			[10, "x86_pkg_temp", 54_000],
			[2, "x86_pkg_temp", 60_000],
		]);
		expect(await readTemperature(root)).toBe(60);
	});
});

describe("readHostSample", () => {
	test("a fixture pair of /proc/stat snapshots gives exactly 23 % CPU", async () => {
		const prev = await readCounters(before);
		const { sample } = await readHostSample(after, prev, 1_000);
		expect(sample.cpuPercent).toBe(23);
	});

	test("without a previous reading CPU is the average since boot", async () => {
		const { sample } = await readHostSample(before, undefined, 1_000);
		expect(sample.cpuPercent).toBe(15);
	});

	test("returns a zod-valid HostSample with memory, load and temperature", async () => {
		const prev = await readCounters(before);
		const { sample } = await readHostSample(after, prev, 1_000);
		expect(HostSample.safeParse(sample).success).toBe(true);
		expect(sample.timestamp).toBe(1_000);
		expect(sample.load1).toBe(1.2);
		expect(sample.load15).toBe(0.7);
		expect(sample.memory).toEqual({
			total: 32_000_000_000,
			// MemAvailable is 20_480_000_000 bytes, so used is what is not available.
			used: 11_520_000_000,
			cache: 6_144_000_000,
		});
		expect(sample.temperatureC).toBe(54);
	});

	test("network and disk rates count whole devices only", async () => {
		const prev = await readCounters(before);
		const { sample } = await readHostSample(after, prev, 1_000);
		expect(sample.network).toEqual([
			{ iface: "eth0", rxBps: 6_000_000, txBps: 2_000_000 },
		]);
		expect(sample.disk.readBps).toBe(12_000_000);
		expect(sample.disk.writeBps).toBe(1_536_000);
	});

	test("disk usage comes from the root filesystem", async () => {
		const { sample } = await readHostSample(after, undefined, 1_000);
		expect(sample.disk.total).toBeGreaterThan(0);
		expect(sample.disk.used).toBeLessThanOrEqual(sample.disk.total);
	});
});

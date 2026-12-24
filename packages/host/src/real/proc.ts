import { access, readdir, readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { HostSample } from "@neo/shared";
import { type CounterSnapshot, rates } from "./rates.js";

const KIB = 1024;
const SECTOR_BYTES = 512;
// Whole disks only, so partitions are not counted twice.
export const WHOLE_DISK =
	/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

/** Counters before boot: a first reading's rates are averages since boot. */
const BOOT: CounterSnapshot = {
	uptimeMs: 0,
	cpu: { idle: 0, total: 0 },
	net: {},
	disk: { read: 0, write: 0 },
};

export interface HostReading {
	sample: HostSample;
	counters: CounterSnapshot;
}

function readText(root: string, path: string): Promise<string> {
	return readFile(join(root, path), "utf8");
}

function fields(line: string): string[] {
	return line.trim().split(/\s+/);
}

function parseCpu(stat: string): CounterSnapshot["cpu"] {
	const line = stat.split("\n").find((entry) => entry.startsWith("cpu "));
	if (!line) throw new Error("/proc/stat has no aggregate cpu line");
	const [
		user = 0,
		nice = 0,
		system = 0,
		idle = 0,
		iowait = 0,
		irq = 0,
		softirq = 0,
		steal = 0,
	] = fields(line.slice(4)).map(Number);
	return {
		idle: idle + iowait,
		total: user + nice + system + idle + iowait + irq + softirq + steal,
	};
}

/**
 * Interfaces with a `device` link are physical. Bridges and VM taps have none,
 * so counting them would count the same packet again. Undefined when the root
 * has no sys/class/net at all (then every non-loopback interface counts).
 */
async function physicalInterfaces(
	root: string,
): Promise<Set<string> | undefined> {
	const base = join(root, "sys/class/net");
	const names = await readdir(base).catch(() => undefined);
	if (names === undefined) return undefined;
	const flags = await Promise.all(
		names.map((name) =>
			access(join(base, name, "device")).then(
				() => true,
				() => false,
			),
		),
	);
	return new Set(names.filter((_, index) => flags[index]));
}

function parseNet(
	netDev: string,
	physical?: Set<string>,
): CounterSnapshot["net"] {
	const net: CounterSnapshot["net"] = {};
	for (const line of netDev.split("\n")) {
		// The two header lines have no colon, so they are skipped too.
		const colon = line.indexOf(":");
		if (colon < 0) continue;
		const iface = line.slice(0, colon).trim();
		if (iface === "lo" || (physical && !physical.has(iface))) continue;
		const values = fields(line.slice(colon + 1)).map(Number);
		// Receive bytes are the first counter, transmit bytes the ninth.
		net[iface] = { rx: values[0] ?? 0, tx: values[8] ?? 0 };
	}
	return net;
}

function parseDisk(diskstats: string): CounterSnapshot["disk"] {
	const disk = { read: 0, write: 0 };
	for (const line of diskstats.split("\n")) {
		const columns = fields(line);
		if (!WHOLE_DISK.test(columns[2] ?? "")) continue;
		// Sectors read is column 6 and sectors written column 10 (1-based).
		disk.read += Number(columns[5] ?? 0) * SECTOR_BYTES;
		disk.write += Number(columns[9] ?? 0) * SECTOR_BYTES;
	}
	return disk;
}

/** Cumulative counters from /proc under `root`. */
export async function readCounters(root = "/"): Promise<CounterSnapshot> {
	const [stat, uptime, netDev, diskstats, physical] = await Promise.all([
		readText(root, "proc/stat"),
		readText(root, "proc/uptime"),
		readText(root, "proc/net/dev"),
		readText(root, "proc/diskstats"),
		physicalInterfaces(root),
	]);
	const uptimeSeconds = Number(fields(uptime)[0]);
	if (!Number.isFinite(uptimeSeconds))
		throw new Error("/proc/uptime is malformed");
	return {
		uptimeMs: uptimeSeconds * 1000,
		cpu: parseCpu(stat),
		net: parseNet(netDev, physical),
		disk: parseDisk(diskstats),
	};
}

function optionalMeminfoBytes(
	meminfo: string,
	key: string,
): number | undefined {
	const match = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(meminfo);
	return match ? Number(match[1]) * KIB : undefined;
}

function meminfoBytes(meminfo: string, key: string): number {
	const value = optionalMeminfoBytes(meminfo, key);
	if (value === undefined) throw new Error(`/proc/meminfo has no ${key}`);
	return value;
}

/**
 * Memory from /proc/meminfo. Used is total minus MemAvailable, the kernel's own
 * estimate of what can be used without swapping. Only a kernel without that key
 * gets the older estimate: total minus free, buffers and cache.
 */
export function parseMemory(meminfo: string): HostSample["memory"] {
	const total = meminfoBytes(meminfo, "MemTotal");
	const cache =
		meminfoBytes(meminfo, "Buffers") + meminfoBytes(meminfo, "Cached");
	const available = optionalMeminfoBytes(meminfo, "MemAvailable");
	const used =
		available === undefined
			? total - meminfoBytes(meminfo, "MemFree") - cache
			: total - available;
	return { total, used: Math.max(0, used), cache };
}

/**
 * Bytes used on a filesystem, as `df` reports its Used column: every block that
 * is not free to root (`bfree`), so the root reserve counts as used. `bavail`,
 * the space non-root users can write, is what df shows as Avail and is not
 * part of used.
 */
export function diskUsed(stats: {
	blocks: number;
	bfree: number;
	bsize: number;
}): number {
	return (stats.blocks - stats.bfree) * stats.bsize;
}

function zoneNumber(name: string): number {
	return Number(name.replace("thermal_zone", ""));
}

/**
 * Temperature in whole degrees Celsius: the package sensor (x86_pkg_temp) when
 * the host has one, else the hottest zone. Undefined when no zone is readable.
 */
export async function readTemperature(
	root: string,
): Promise<number | undefined> {
	const base = join(root, "sys/class/thermal");
	const names = await readdir(base).catch(() => []);
	const zones = names
		.filter((name) => /^thermal_zone\d+$/.test(name))
		.sort((a, b) => zoneNumber(a) - zoneNumber(b));
	const readings: Array<{ type: string; celsius: number }> = [];
	for (const zone of zones) {
		const dir = join(base, zone);
		const raw = await readFile(join(dir, "temp"), "utf8").catch(
			() => undefined,
		);
		// The kernel reports millidegrees.
		const celsius = raw === undefined ? Number.NaN : Number(raw) / 1000;
		if (!Number.isFinite(celsius)) continue;
		const type = await readFile(join(dir, "type"), "utf8").then(
			(text) => text.trim(),
			() => "",
		);
		readings.push({ type, celsius });
	}
	const chosen =
		readings.find((reading) => reading.type === "x86_pkg_temp") ??
		readings.reduce<(typeof readings)[number] | undefined>(
			(hottest, reading) =>
				hottest === undefined || reading.celsius > hottest.celsius
					? reading
					: hottest,
			undefined,
		);
	return chosen === undefined ? undefined : Math.round(chosen.celsius);
}

/**
 * One host sample from the /proc and /sys tree under `root`. Rates are taken
 * against `prev` (the counters of the previous call); the returned counters are
 * what the next call should pass. Timestamp is UTC epoch ms from the caller.
 */
export async function readHostSample(
	root = "/",
	prev: CounterSnapshot = BOOT,
	timestamp = Date.now(),
): Promise<HostReading> {
	const [counters, loadavg, meminfo, stats, temperatureC] = await Promise.all([
		readCounters(root),
		readText(root, "proc/loadavg"),
		readText(root, "proc/meminfo"),
		statfs(root),
		readTemperature(root),
	]);
	const [load1 = 0, load5 = 0, load15 = 0] = fields(loadavg).map(Number);
	const throughput = rates(prev, counters);

	const sample: HostSample = {
		timestamp,
		cpuPercent: throughput.cpuPercent,
		load1,
		load5,
		load15,
		memory: parseMemory(meminfo),
		disk: {
			total: stats.blocks * stats.bsize,
			used: diskUsed(stats),
			readBps: throughput.disk.readBps,
			writeBps: throughput.disk.writeBps,
		},
		network: throughput.network,
		...(temperatureC === undefined ? {} : { temperatureC }),
	};
	return { sample, counters };
}

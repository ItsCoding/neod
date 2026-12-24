import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScopeCounters, ScopeSnapshot } from "../ports.js";
import { type IoDevices, ioDevices } from "./disk-counters.js";

// cgroup v2 under `<root>/sys/fs/cgroup`. A scope's counters include everything below it, so one directory per VM, container or
// service is enough: `machine.slice/*.scope` (libvirt), `system.slice/*.service` and `system.slice/docker-*.scope` (Docker with
// the systemd driver), `docker/<id>` (Docker with the cgroupfs driver) and `user.slice` as one. Nothing is written, and a file a
// scope does not have (a controller that is not enabled there) reads as missing, never as an error.

const CGROUP = "sys/fs/cgroup";
/** At most this many scopes are read in one round, so a host with a runaway number of units cannot stall a sample. */
export const MAX_SCOPES = 400;
const KIB = 1024;

const text = (path: string): Promise<string | null> =>
	readFile(path, "utf8").then(
		(value) => value,
		() => null,
	);

/** `usage_usec 123` of `cpu.stat`; null when the file or the line is missing. */
export function parseCpuStat(content: string | null): number | null {
	if (content === null) return null;
	const match = /^usage_usec\s+(\d+)\s*$/m.exec(content);
	return match ? Number(match[1]) : null;
}

/** A plain number file (`memory.current`, `pids.current`); `max` and anything else that is not a number is null. */
export function parseNumberFile(content: string | null): number | null {
	if (content === null) return null;
	const trimmed = content.trim();
	return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/** `inactive_file` of `memory.stat`, the page cache the kernel can drop; 0 when missing. */
export function parseInactiveFile(content: string | null): number {
	if (content === null) return 0;
	const match = /^inactive_file\s+(\d+)\s*$/m.exec(content);
	return match ? Number(match[1]) : 0;
}

/**
 * `rbytes` and `wbytes` of `io.stat`, summed over the devices that count (`ioDevices`: a byte that goes through LVM or LUKS
 * has a line per layer), or over all of them without that set. A line without the numbers adds nothing.
 */
export function parseIoStat(
	content: string | null,
	devices?: IoDevices,
): {
	read: number;
	write: number;
} {
	let read = 0;
	let write = 0;
	for (const line of (content ?? "").split("\n")) {
		const device = line.slice(0, line.indexOf(" "));
		const r = /\brbytes=(\d+)/.exec(line);
		const w = /\bwbytes=(\d+)/.exec(line);
		if (r && (devices?.read.has(device) ?? true)) read += Number(r[1]);
		if (w && (devices?.write.has(device) ?? true)) write += Number(w[1]);
	}
	return { read, write };
}

/** The number of CPUs from `/sys/devices/system/cpu/online` (`0-3,6`); null when it does not parse. */
export function parseCpuList(content: string | null): number | null {
	if (content === null) return null;
	let count = 0;
	for (const part of content.trim().split(",")) {
		const range = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
		if (!range) return null;
		const from = Number(range[1]);
		const to = range[2] === undefined ? from : Number(range[2]);
		if (to < from) return null;
		count += to - from + 1;
	}
	return count > 0 ? count : null;
}

function memTotal(meminfo: string | null): number {
	const match = /^MemTotal:\s+(\d+) kB/m.exec(meminfo ?? "");
	return match ? Number(match[1]) * KIB : 0;
}

/** Directory names that are scopes worth reading in `dir`. */
async function children(
	root: string,
	dir: string,
	wanted: (name: string) => boolean,
): Promise<string[]> {
	const entries = await readdir(join(root, CGROUP, dir), {
		withFileTypes: true,
	}).catch(() => []);
	return entries
		.filter((e) => e.isDirectory() && wanted(e.name))
		.map((e) => `${dir}/${e.name}`)
		.sort();
}

/** The scope paths of this host, relative to the cgroup root. */
export async function listScopes(root: string): Promise<string[]> {
	const [machines, system, docker] = await Promise.all([
		children(root, "machine.slice", (n) => n.endsWith(".scope")),
		children(
			root,
			"system.slice",
			(n) =>
				n.endsWith(".service") || /^docker-[0-9a-f]{12,64}\.scope$/.test(n),
		),
		children(root, "docker", (n) => /^[0-9a-f]{12,64}$/.test(n)),
	]);
	const user = await text(join(root, CGROUP, "user.slice/cpu.stat"));
	return [
		...machines,
		...system,
		...docker,
		...(user === null ? [] : ["user.slice"]),
	].slice(0, MAX_SCOPES);
}

async function readScope(
	root: string,
	path: string,
	devices: IoDevices | undefined,
): Promise<ScopeCounters | null> {
	const base = join(root, CGROUP, path);
	const [cpu, current, stat, max, io, pids] = await Promise.all([
		text(join(base, "cpu.stat")),
		text(join(base, "memory.current")),
		text(join(base, "memory.stat")),
		text(join(base, "memory.max")),
		text(join(base, "io.stat")),
		text(join(base, "pids.current")),
	]);
	const cpuUsec = parseCpuStat(cpu);
	const memory = parseNumberFile(current);
	// The directory went away between the listing and the read: nothing to report.
	if (cpuUsec === null && memory === null) return null;
	const inactive = parseInactiveFile(stat);
	const { read, write } = parseIoStat(io, devices);
	return {
		path,
		cpuUsec: cpuUsec ?? 0,
		memoryBytes: Math.max(0, (memory ?? 0) - inactive),
		memoryLimitBytes: parseNumberFile(max),
		ioReadBytes: read,
		ioWriteBytes: write,
		pids: parseNumberFile(pids),
	};
}

export interface CgroupReaderOptions {
	root?: string;
	clock?: () => number;
}

/** A reading of the scopes, or `available: false` with the reason when this host has no cgroup v2. */
export async function readScopes(
	options: CgroupReaderOptions = {},
): Promise<ScopeSnapshot> {
	const root = options.root ?? "/";
	const at = (options.clock ?? Date.now)();
	const [controllers, online, cpuinfo, meminfo] = await Promise.all([
		text(join(root, CGROUP, "cgroup.controllers")),
		text(join(root, "sys/devices/system/cpu/online")),
		text(join(root, "proc/cpuinfo")),
		text(join(root, "proc/meminfo")),
	]);
	const cpuCount =
		parseCpuList(online) ?? (cpuinfo?.match(/^processor\s*:/gm)?.length || 0);
	const base = { at, cpuCount, memTotalBytes: memTotal(meminfo) };
	if (controllers === null) {
		return {
			...base,
			available: false,
			reason:
				"This host does not mount cgroup v2 at /sys/fs/cgroup, so per-VM and per-container numbers are not available.",
			scopes: [],
		};
	}
	const paths = await listScopes(root);
	const devices = await ioDevices(root);
	const read = await Promise.all(paths.map((p) => readScope(root, p, devices)));
	return {
		...base,
		available: true,
		reason: null,
		scopes: read.filter((s): s is ScopeCounters => s !== null),
	};
}

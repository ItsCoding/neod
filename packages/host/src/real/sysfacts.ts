import { readdir, readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { FailedUnit, SensorFact } from "@neo/shared";
import { execFileResult } from "../exec.js";
import type { HostExec, RawSystemFacts } from "../ports.js";
import { parseCpuList } from "./cgroups.js";

// What the System tab shows besides the per-owner numbers: load, swap, pressure, disks, sensors, failed units. Everything is
// read from `<root>/proc`, `<root>/sys` and one `systemctl` call, with no shell and nothing the owner typed.

const KIB = 1024;
const MAX_SENSORS = 64;
const MAX_FAILED = 50;
/** Only these are read for usage. A network mount that has gone away hangs `statfs`, and the Storage page already covers shares. */
const LOCAL_FS = new Set([
	"ext2",
	"ext3",
	"ext4",
	"xfs",
	"btrfs",
	"f2fs",
	"zfs",
]);
const SKIPPED_MOUNT_PREFIXES = [
	"/var/lib/docker",
	"/var/lib/containerd",
	"/snap",
	"/run",
	"/proc",
	"/sys",
	"/dev",
];
const MAX_MOUNTS = 24;

const text = (path: string): Promise<string | null> =>
	readFile(path, "utf8").then(
		(value) => value,
		() => null,
	);

const meminfoKiB = (meminfo: string, key: string): number | null => {
	const match = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(meminfo);
	return match ? Number(match[1]) * KIB : null;
};

export function parseLoadavg(content: string | null): RawSystemFacts["load"] {
	const [one, five, fifteen] = (content ?? "")
		.trim()
		.split(/\s+/)
		.slice(0, 3)
		.map(Number);
	const ok = (v: number | undefined) =>
		v !== undefined && Number.isFinite(v) && v >= 0 ? v : 0;
	return { one: ok(one), five: ok(five), fifteen: ok(fifteen) };
}

/** `some avg10=1.50 avg60=...` of a pressure file; null when the file or the line is missing. */
export function parsePressure(content: string | null): number | null {
	const match = /^some\s+avg10=([0-9.]+)/m.exec(content ?? "");
	if (!match) return null;
	const value = Number(match[1]);
	return Number.isFinite(value) ? Math.min(100, value) : null;
}

const unescapeMount = (value: string): string =>
	value.replace(/\\([0-7]{3})/g, (_m, oct: string) =>
		String.fromCharCode(Number.parseInt(oct, 8)),
	);

/**
 * `/proc/mounts` to the local file systems worth showing: a known local type, not under a runtime path, one line per device
 * (a bind mount or a btrfs subvolume of the same device is the same disk).
 */
export function parseMounts(
	content: string | null,
): { mount: string; fstype: string }[] {
	const seen = new Set<string>();
	const out: { mount: string; fstype: string }[] = [];
	for (const line of (content ?? "").split("\n")) {
		const [device, mount, fstype] = line.split(" ");
		if (!device || !mount || !fstype || !LOCAL_FS.has(fstype)) continue;
		const path = unescapeMount(mount);
		// a name with a line break or control character is not one to show or to key history on
		if (!path.startsWith("/") || path.length > 200 || /\p{Cc}/u.test(path))
			continue;
		if (
			SKIPPED_MOUNT_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))
		)
			continue;
		if (seen.has(device)) continue;
		seen.add(device);
		out.push({ mount: path, fstype });
		if (out.length >= MAX_MOUNTS) break;
	}
	return out;
}

/** `systemctl --failed --plain --no-legend` lines: `unit load active sub description...`. */
export function parseFailedUnits(output: string): FailedUnit[] {
	const out: FailedUnit[] = [];
	for (const raw of output.split("\n")) {
		const line = raw.replace(/^[\s●*×]+/u, "").trim();
		if (line === "") continue;
		const match = /^(\S+)\s+\S+\s+\S+\s+\S+\s*(.*)$/.exec(line);
		if (!match?.[1]) continue;
		// A unit name is plain; anything else in the first column is not a unit line.
		if (
			!/^[\w@:.\\-]+\.(service|socket|mount|timer|target|path|scope|slice|device|swap)$/.test(
				match[1],
			)
		)
			continue;
		out.push({
			unit: match[1],
			description: (match[2] ?? "").replace(/\p{Cc}/gu, " ").slice(0, 200),
		});
		if (out.length >= MAX_FAILED) break;
	}
	return out;
}

async function readSensors(root: string): Promise<SensorFact[]> {
	const base = join(root, "sys/class/hwmon");
	const chips = (await readdir(base).catch(() => [])).sort();
	const out: SensorFact[] = [];
	for (const dir of chips) {
		if (!/^hwmon\d+$/.test(dir)) continue;
		const chipDir = join(base, dir);
		const chip = ((await text(join(chipDir, "name"))) ?? dir).trim() || dir;
		const files = (await readdir(chipDir).catch(() => [])).sort();
		for (const file of files) {
			const temp = /^temp(\d+)_input$/.exec(file);
			const fan = /^fan(\d+)_input$/.exec(file);
			const index = temp?.[1] ?? fan?.[1];
			if (index === undefined) continue;
			const raw = Number(((await text(join(chipDir, file))) ?? "").trim());
			if (!Number.isFinite(raw)) continue;
			const kind = temp ? "temp" : "fan";
			const value = kind === "temp" ? raw / 1000 : raw;
			// An unplugged probe reads far outside anything real.
			if (kind === "temp" && (value < -50 || value > 200)) continue;
			if (kind === "fan" && value < 0) continue;
			const label =
				((await text(join(chipDir, `${kind}${index}_label`))) ?? "").trim() ||
				`${kind}${index}`;
			let high: number | null = null;
			if (kind === "temp") {
				const max =
					(await text(join(chipDir, `temp${index}_max`))) ??
					(await text(join(chipDir, `temp${index}_crit`)));
				const parsed = max === null ? Number.NaN : Number(max.trim()) / 1000;
				high =
					Number.isFinite(parsed) && parsed > 0 && parsed < 200 ? parsed : null;
			}
			out.push({ chip, label: label.slice(0, 60), kind, value, high });
			if (out.length >= MAX_SENSORS) return out;
		}
	}
	return out;
}

export interface SysFactsOptions {
	root?: string;
	clock?: () => number;
	exec?: HostExec;
	systemctl?: string;
	statfs?: (path: string) => Promise<{
		blocks: number;
		bsize: number;
		bfree: number;
		/** Free for an ordinary user: ext4 keeps 5 percent for root, so this is the free space a workload sees. */
		bavail: number;
	}>;
}

const defaultStatfs = async (path: string) => {
	const s = await statfs(path);
	return {
		blocks: s.blocks,
		bsize: s.bsize,
		bfree: s.bfree,
		bavail: s.bavail,
	};
};

/** One reading of the system facts. A part that cannot be read is empty or null, never an error. */
export async function readSystemFacts(
	options: SysFactsOptions = {},
): Promise<RawSystemFacts> {
	const root = options.root ?? "/";
	const exec = options.exec ?? execFileResult;
	const stat = options.statfs ?? defaultStatfs;
	const at = (options.clock ?? Date.now)();
	const [
		loadavg,
		meminfo,
		uptime,
		online,
		cpuinfo,
		mounts,
		pcpu,
		pmem,
		pio,
		sensors,
	] = await Promise.all([
		text(join(root, "proc/loadavg")),
		text(join(root, "proc/meminfo")),
		text(join(root, "proc/uptime")),
		text(join(root, "sys/devices/system/cpu/online")),
		text(join(root, "proc/cpuinfo")),
		text(join(root, "proc/mounts")),
		text(join(root, "proc/pressure/cpu")),
		text(join(root, "proc/pressure/memory")),
		text(join(root, "proc/pressure/io")),
		readSensors(root),
	]);
	const info = meminfo ?? "";
	const memTotal = meminfoKiB(info, "MemTotal") ?? 0;
	const available = meminfoKiB(info, "MemAvailable");
	const swapTotal = meminfoKiB(info, "SwapTotal") ?? 0;
	const swapFree = meminfoKiB(info, "SwapFree") ?? swapTotal;
	const uptimeSeconds = Number((uptime ?? "").trim().split(/\s+/)[0]);

	const disks = (
		await Promise.all(
			parseMounts(mounts).map(async ({ mount, fstype }) => {
				try {
					const s = await stat(join(root, mount));
					return {
						mount,
						fstype,
						// what a workload can use: the used bytes plus what is free for it (not the root-reserved blocks)
						totalBytes: (s.blocks - s.bfree + s.bavail) * s.bsize,
						usedBytes: Math.max(0, (s.blocks - s.bfree) * s.bsize),
					};
				} catch {
					return null;
				}
			}),
		)
	).filter((d): d is NonNullable<typeof d> => d !== null && d.totalBytes > 0);

	let failedUnits: RawSystemFacts["failedUnits"] = { known: false, units: [] };
	try {
		const result = await exec(
			options.systemctl ?? "/usr/bin/systemctl",
			["--failed", "--plain", "--no-legend", "--no-pager"],
			{ timeoutMs: 5000 },
		);
		if (result.code === 0)
			failedUnits = { known: true, units: parseFailedUnits(result.stdout) };
	} catch {
		// systemctl is not there (a container, a Mac): the panel says it does not know.
	}

	return {
		at,
		cpuCount:
			parseCpuList(online) ?? (cpuinfo?.match(/^processor\s*:/gm)?.length || 0),
		load: parseLoadavg(loadavg),
		memory: {
			totalBytes: memTotal,
			usedBytes: available === null ? 0 : Math.max(0, memTotal - available),
		},
		swap: {
			totalBytes: swapTotal,
			usedBytes: Math.max(0, swapTotal - swapFree),
		},
		pressure: {
			cpu: parsePressure(pcpu),
			memory: parsePressure(pmem),
			io: parsePressure(pio),
		},
		uptimeSeconds: Number.isFinite(uptimeSeconds) ? uptimeSeconds : 0,
		mounts: disks,
		sensors,
		failedUnits,
	};
}

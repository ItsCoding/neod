import type { DiskCounterGroup, DiskCounters } from "@neo/shared";
import type {
	ActivityDriver,
	DockerDriver,
	RawSystemFacts,
	ScopeCounters,
	ScopeSnapshot,
	VmDriver,
} from "../ports.js";
import { SECOND_BOX_MOUNTS } from "./disk.js";
import type { ProcessScenario } from "./process-scenario.js";

// A synthetic cgroup tree for the mock host: one scope per running container and machine of the mock drivers, plus a few units.
// The counters are cumulative like the kernel's, rise at a steady rate per scope with a slow wave on top (the wave's slope never
// goes below zero), so the app shows believable moving numbers and a rate computed from two readings is never negative.

const HOST_CPUS = 8;
const GIB = 1024 ** 3;
const START = Date.UTC(2026, 9, 27, 12, 0, 0);

const UNITS = [
	["neo.service", 0.04, 180],
	["neo-caddy.service", 0.01, 60],
	["libvirtd.service", 0.02, 90],
	["docker.service", 0.03, 220],
	["tailscaled.service", 0.005, 45],
] as const;

const hash = (text: string): number => {
	let h = 2166136261;
	for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
	return h >>> 0;
};

/** systemd's escaping of a unit name in a path: `-` and other odd characters become `\xNN`. */
export const systemdEscape = (name: string): string =>
	[...name]
		.map((ch) =>
			/[A-Za-z0-9:_.]/.test(ch)
				? ch
				: `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`,
		)
		.join("");

function counters(
	path: string,
	cores: number,
	memMiB: number,
	now: number,
): ScopeCounters {
	const seconds = Math.max(0, (now - START) / 1000);
	const h = hash(path);
	const period = 20 + (h % 40);
	const phase = h % 7;
	// The slope is cores * (1 + sin / 2): never below half a core's worth, so the counter only rises.
	const cpuSeconds =
		cores * seconds +
		0.5 *
			cores *
			period *
			(Math.cos(phase) - Math.cos(seconds / period + phase));
	const mem =
		memMiB * 1024 ** 2 * (1 + 0.05 * Math.sin(seconds / 90 + (h % 5)));
	const ioBase = 1 + (h % 5);
	return {
		path,
		cpuUsec: Math.round(cpuSeconds * 1e6),
		memoryBytes: Math.round(mem),
		memoryLimitBytes: null,
		ioReadBytes: Math.round(seconds * ioBase * 40_000),
		ioWriteBytes: Math.round(seconds * ioBase * 15_000),
		pids: 4 + (h % 30),
	};
}

export interface MockActivityOptions {
	docker: Pick<DockerDriver, "containers">;
	vm: Pick<VmDriver, "list">;
	clock?: () => number;
	/** The script behind the NFS tables and the sockets, the same one the mock helper answers from; without it there is neither. */
	processes?: Pick<ProcessScenario, "tables" | "tcp">;
	/** The file systems of the mock's second box instead of this server's. */
	secondBox?: boolean;
}

/** When the mock host started, for the counters of disk use: twelve days before `START`, as its uptime says. */
const BOOT = START - 12 * 86_400_000;
/** The drives of `disk.drives` of the mock helper (see `drives.ts`), by the kernel's name. */
const DISKS = [
	["nvme0n1", 500e9],
	["sda", 2000e9],
	["sdb", 4000e9],
] as const;

/**
 * The counters of disk use of the mock host: the same scopes as above, each on one of its drives, with a slice over the ones
 * below it, and drives that hold the sum of the top ones and a little of their own. Every number rises with the clock.
 */
function mockDiskCounters(scopes: ScopeSnapshot): DiskCounters {
	const uptimeMs = Math.max(0, scopes.at - BOOT);
	const disks = DISKS.map(([name, sizeBytes], i) => ({
		name,
		seq: i + 1,
		sizeBytes,
		readBytes: 0,
		writeBytes: 0,
	}));
	const groups = new Map<string, DiskCounterGroup>();
	const add = (path: string, disk: number, read: number, write: number) => {
		const group = groups.get(path) ?? { path, id: hash(path), io: [] };
		groups.set(path, group);
		const dev = DISKS[disk]?.[0] ?? "nvme0n1";
		const line = group.io?.find((l) => l.dev === dev);
		if (line) {
			line.readBytes += read;
			line.writeBytes += write;
		} else
			group.io?.push({
				dev,
				layer: "disk",
				readBytes: read,
				writeBytes: write,
			});
	};
	const onDisk = (disk: number, read: number, write: number) => {
		const found = disks[disk];
		if (!found) return;
		found.readBytes += read;
		found.writeBytes += write;
	};
	for (const scope of scopes.scopes) {
		const disk = scope.path.startsWith("machine.slice/") ? 1 : 0;
		const { ioReadBytes: read, ioWriteBytes: write } = scope;
		add(scope.path, disk, read, write);
		const parent = scope.path.split("/")[0] ?? "";
		if (parent !== scope.path) add(parent, disk, read, write);
		onDisk(disk, read, write);
	}
	// what ended containers left in the slice, and what the file system wrote by itself
	const seconds = Math.floor(uptimeMs / 1000);
	add("system.slice", 0, seconds * 4000, seconds * 9000);
	onDisk(0, seconds * 6000, seconds * 30_000);
	onDisk(2, seconds * 2000, seconds * 1000);
	return {
		bootId: "00000000-0000-4000-8000-000000000001",
		uptimeMs,
		disks,
		groups: [...groups.values()],
		truncated: false,
	};
}

export function createMockActivity(
	options: MockActivityOptions,
): ActivityDriver {
	const clock = options.clock ?? Date.now;
	const driver: ActivityDriver = {
		async diskCounters() {
			return mockDiskCounters(await driver.scopes());
		},
		async tcpSockets(nas) {
			return options.processes?.tcp(nas) ?? { sockets: [], truncated: false };
		},
		async nfsTables() {
			return options.processes?.tables() ?? { mountstats: "", mountinfo: "" };
		},
		async scopes(): Promise<ScopeSnapshot> {
			const now = clock();
			const scopes: ScopeCounters[] = [];
			const machines = await options.vm.list().catch(() => []);
			machines
				.filter((m) => m.state === "running")
				.forEach((m, i) => {
					scopes.push(
						counters(
							`machine.slice/machine-qemu\\x2d${i + 1}\\x2d${systemdEscape(m.name)}.scope`,
							0.15 + (hash(m.name) % 10) / 20,
							Math.max(256, m.memoryMiB),
							now,
						),
					);
				});
			const containers = await options.docker.containers({ all: false });
			for (const c of containers) {
				if (c.state !== "running") continue;
				scopes.push(
					counters(
						`system.slice/docker-${c.id}.scope`,
						0.02 + (hash(c.id) % 10) / 100,
						48 + (hash(c.id) % 300),
						now,
					),
				);
			}
			for (const [unit, cores, mem] of UNITS)
				scopes.push(counters(`system.slice/${unit}`, cores, mem, now));
			scopes.push(counters("user.slice", 0.01, 120, now));
			return {
				available: true,
				reason: null,
				at: now,
				cpuCount: HOST_CPUS,
				memTotalBytes: 32 * GIB,
				scopes,
			};
		},
		async facts(): Promise<RawSystemFacts> {
			const now = clock();
			const seconds = Math.max(0, (now - START) / 1000);
			return {
				at: now,
				cpuCount: HOST_CPUS,
				load: { one: 1.2, five: 0.9, fifteen: 0.7 },
				memory: { totalBytes: 32 * GIB, usedBytes: 14.2 * GIB },
				swap: { totalBytes: 4 * GIB, usedBytes: 0.2 * GIB },
				pressure: { cpu: 1.5, memory: 0.1, io: 2.2 },
				uptimeSeconds: 86_400 * 12 + seconds,
				mounts: options.secondBox
					? SECOND_BOX_MOUNTS.map(
							({ mount, fstype, totalBytes, usedBytes }) => ({
								mount,
								fstype,
								totalBytes,
								usedBytes,
							}),
						)
					: [
							{
								mount: "/",
								fstype: "ext4",
								totalBytes: 931 * 1e9,
								// grows 1 GB a day, so the forecast has something to say
								usedBytes: Math.round(412e9 + (seconds / 86_400) * 1e9),
							},
							{
								mount: "/var/lib/libvirt",
								fstype: "xfs",
								totalBytes: 1.8e12,
								usedBytes: 6e11,
							},
						],
				sensors: [
					{
						chip: "coretemp",
						label: "Package id 0",
						kind: "temp",
						value: 54,
						high: 100,
					},
					{
						chip: "nct6798",
						label: "fan2",
						kind: "fan",
						value: 1180,
						high: null,
					},
				],
				failedUnits: { known: true, units: [] },
			};
		},
	};
	return driver;
}

import type {
	ActivityEvent,
	ActivityPoint,
	ActivityRow,
	ActivitySnapshot,
	SystemFacts,
} from "@neo/shared";

export const T0 = Date.UTC(2026, 10, 16, 12);
export const GIB = 1e9;

export function row(
	kind: ActivityRow["kind"],
	key: string,
	patch: Partial<ActivityRow> = {},
): ActivityRow {
	return {
		kind,
		key,
		name: key,
		stack: null,
		service: null,
		cpuPct: 0,
		memBytes: 0,
		ioReadBps: 0,
		ioWriteBps: 0,
		netRxBps: 0,
		netTxBps: 0,
		usedBytes: null,
		totalBytes: null,
		pids: null,
		state: null,
		...patch,
	};
}

/** A busy little host: 3 stacks, a machine, two services, three containers; the host is a bit above the sum. */
export function snapshot(
	patch: Partial<ActivitySnapshot> = {},
): ActivitySnapshot {
	return {
		at: T0,
		hostCpuCount: 8,
		memTotalBytes: 32 * GIB,
		sources: {
			cgroups: { ok: true, reason: null },
			docker: { ok: true, reason: null },
			libvirt: { ok: true, reason: null },
		},
		rows: [
			row("host", "host", {
				name: "Host",
				cpuPct: 40,
				memBytes: 16 * GIB,
				totalBytes: 32 * GIB,
				ioReadBps: 2_000_000,
				ioWriteBps: 1_000_000,
				netRxBps: 500_000,
				netTxBps: 100_000,
			}),
			row("stack", "media", {
				cpuPct: 12,
				memBytes: 4 * GIB,
				netRxBps: 400_000,
			}),
			row("stack", "web", { cpuPct: 5, memBytes: 2 * GIB }),
			row("vm", "uuid-1", {
				name: "win11",
				state: "running",
				cpuPct: 15,
				memBytes: 8 * GIB,
				totalBytes: 8 * GIB,
				ioReadBps: 1_500_000,
			}),
			row("unit", "neo.service", { cpuPct: 1, memBytes: 200 * 1e6 }),
			row("unit", "docker.service", { cpuPct: 2, memBytes: 400 * 1e6 }),
			row("container", "media-jellyfin-1", {
				stack: "media",
				service: "jellyfin",
				state: "running",
				cpuPct: 11,
				memBytes: 3 * GIB,
				netRxBps: 400_000,
			}),
			row("container", "media-db-1", {
				stack: "media",
				service: "db",
				state: "running",
				cpuPct: 1,
				memBytes: 1 * GIB,
			}),
			row("container", "web-nginx-1", {
				stack: "web",
				service: "nginx",
				state: "running",
				cpuPct: 5,
				memBytes: 2 * GIB,
			}),
			row("disk", "/", { usedBytes: 400 * GIB, totalBytes: 900 * GIB }),
		],
		...patch,
	};
}

export function points(count: number, cpu = (i: number) => i): ActivityPoint[] {
	return Array.from({ length: count }, (_, i) => ({
		at: T0 - (count - i) * 60_000,
		cpuPct: cpu(i),
		memBytes: 1 * GIB,
		ioReadBps: 1000 * i,
		ioWriteBps: 500 * i,
		netRxBps: 2000 * i,
		netTxBps: 100 * i,
		usedBytes: null,
		totalBytes: null,
	}));
}

export function facts(patch: Partial<SystemFacts> = {}): SystemFacts {
	return {
		at: T0,
		cpuCount: 8,
		load: { one: 0.52, five: 0.4, fifteen: 0.31 },
		memory: { totalBytes: 32 * GIB, usedBytes: 16 * GIB },
		swap: { totalBytes: 4 * GIB, usedBytes: GIB / 2 },
		pressure: { cpu: 1.5, memory: 0, io: 3 },
		uptimeSeconds: 86_400 * 3 + 3600 * 5,
		disks: [
			{
				mount: "/",
				fstype: "ext4",
				totalBytes: 900 * GIB,
				usedBytes: 400 * GIB,
				forecast: {
					bytesPerDay: 10 * GIB,
					fullAt: T0 + 50 * 86_400_000,
					reason: "none",
					basedOnHours: 100,
				},
			},
			{
				mount: "/mnt/data",
				fstype: "xfs",
				totalBytes: 2000 * GIB,
				usedBytes: 100 * GIB,
				forecast: {
					bytesPerDay: 0,
					fullAt: null,
					reason: "short-history",
					basedOnHours: 1,
				},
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
			{ chip: "nct6798", label: "fan2", kind: "fan", value: 1180, high: null },
		],
		failedUnits: {
			known: true,
			units: [{ unit: "neo-backup.service", description: "Neo backup run" }],
		},
		smart: {
			available: false,
			reason: "SMART needs a helper this version lacks.",
		},
		...patch,
	};
}

export const events: ActivityEvent[] = [
	{
		id: 2,
		at: T0 - 120_000,
		kind: "container",
		severity: "error",
		title: "Container web-nginx-1 ran out of memory",
		detail: "Stack web",
		subjectKind: "stack",
		subjectKey: "web",
		source: "docker",
	},
	{
		id: 1,
		at: T0 - 3_600_000,
		kind: "deploy",
		severity: "info",
		title: "Deployed media (revision 4)",
		detail: "Started by: manual",
		subjectKind: "stack",
		subjectKey: "media",
		source: "stacks",
	},
];

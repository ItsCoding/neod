import type {
	HostCapacity,
	IsoImage,
	Machine,
	MachineDetail,
} from "@neo/shared";

const GIB_BYTES = 1e9;
const NOW = Date.UTC(2026, 9, 30, 9, 0, 0);

/** The three seed machines of the click dummy, as the contract describes them (see the M1 seed in `mock/vm-seed.ts`). */
export const DEBIAN = machine({
	id: "3f2c1f7e-6a4d-4b8e-9c1d-2a7f0e5b1001",
	name: "dev-debian-01",
	preset: "linux",
	os: { family: "linux", label: "Debian 13" },
	state: "running",
	vcpus: 4,
	memoryMiB: 8192,
	maxMemoryMiB: 8192,
	diskCapacityBytes: 100 * GIB_BYTES,
	diskAllocationBytes: 60 * GIB_BYTES,
	ip: "10.0.0.41",
	ipSource: "agent",
	autostart: true,
	startedAt: NOW - 3 * 3_600_000,
	cpuPercent: 12,
	memoryUsedMiB: 3100,
});

export const WIN11 = machine({
	id: "3f2c1f7e-6a4d-4b8e-9c1d-2a7f0e5b1002",
	name: "win11-desktop",
	preset: "windows11",
	os: { family: "windows", label: "Windows 11 Pro" },
	state: "running",
	firmware: "uefi-secure",
	tpm: true,
	vcpus: 6,
	memoryMiB: 12288,
	maxMemoryMiB: 12288,
	diskCapacityBytes: 160 * GIB_BYTES,
	diskAllocationBytes: 100 * GIB_BYTES,
	ip: "10.0.0.42",
	ipSource: "agent",
	startedAt: NOW - 42 * 60_000,
	cpuPercent: 31,
	memoryUsedMiB: 6400,
});

export const HAOS = machine({
	id: "3f2c1f7e-6a4d-4b8e-9c1d-2a7f0e5b1003",
	name: "haos",
	preset: null,
	managed: true,
	os: { family: "other", label: "Home Assistant OS" },
	state: "stopped",
	vcpus: 2,
	memoryMiB: 4096,
	maxMemoryMiB: 4096,
	diskCapacityBytes: 20 * GIB_BYTES,
	diskAllocationBytes: 14 * GIB_BYTES,
});

export const SEED_MACHINES: Machine[] = [DEBIAN, WIN11, HAOS];

export const CAPACITY: HostCapacity = {
	arch: "x86_64",
	accel: "kvm",
	threads: 12,
	memoryMiB: 32768,
	assignedVcpus: 12,
	assignedMemoryMiB: 24576,
	pool: {
		capacityBytes: 931 * GIB_BYTES,
		allocationBytes: 412 * GIB_BYTES,
		availableBytes: 519 * GIB_BYTES,
	},
	provisionedBytes: 260 * GIB_BYTES,
	reservePercent: 10,
	reserveBytes: 93 * GIB_BYTES,
	overcommitted: false,
	belowReserve: false,
	bridges: ["br0"],
	natAvailable: true,
	presets: ["linux", "windows11", "other"],
};

export const ISO_IMAGES: IsoImage[] = [
	{
		name: "Win11_24H2_English_x64.iso",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 6 * GIB_BYTES,
		kind: "installer",
		addedAt: NOW - 86_400_000,
		usedBy: [{ machine: "win11-desktop", how: "source" }],
	},
	{
		name: "debian-13.1.0-amd64-netinst.iso",
		pool: "neo-iso",
		folder: null,
		sizeBytes: 0.7 * GIB_BYTES,
		kind: "installer",
		addedAt: NOW - 5 * 86_400_000,
		usedBy: [],
	},
];

/** A machine with the detail fields zeroed; tests override what they need. */
export function machine(
	overrides: Partial<Machine> & { name: string },
): Machine {
	return {
		id: "00000000-0000-4000-8000-000000000000",
		title: null,
		managed: true,
		preset: "linux",
		os: { family: "linux", label: "Linux" },
		state: "stopped",
		pausedReason: null,
		busy: null,
		vcpus: 2,
		memoryMiB: 2048,
		maxMemoryMiB: 2048,
		diskCapacityBytes: 20 * GIB_BYTES,
		diskAllocationBytes: 4 * GIB_BYTES,
		ip: null,
		ipSource: null,
		autostart: false,
		firmware: "uefi",
		tpm: false,
		startedAt: null,
		cpuPercent: null,
		memoryUsedMiB: null,
		box: "local",
		offline: false,
		stoppedAt: null,
		...overrides,
	};
}

export function detailOf(base: Machine): MachineDetail {
	return {
		...base,
		arch: "x86_64",
		machineType: "q35",
		cpuModel: "host-passthrough",
		disks: [],
		cdroms: [],
		nics: [],
		keymap: "en-us",
		video: "virtio",
		clipboard: base.preset === "linux",
		bootOrder: ["disk", "cdrom"],
		pendingRestart: [],
		snapshotCount: 0,
		snapshots: {
			strategy: "internal",
			offline: { allowed: true, reason: null },
			live: { allowed: true, reason: null, includesMemory: true },
			warnings: [],
		},
	};
}

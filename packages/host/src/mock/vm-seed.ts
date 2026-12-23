import type { MachineDetail, Snapshot } from "@neo/shared";

// Values from the click dummy (docs/design/click-dummy/js/data.js: MACHINES, SNAPSHOTS, ISOS, HOST).
// GiB is 2^30 bytes for disks and memory; image sizes in the dummy are GB (10^9).

export const GIB = 2 ** 30;
export const MIB = 2 ** 20;

/** Sun 25 Oct 2026, 18:42 UTC: the click dummy's demo clock. */
export const SEED_NOW = Date.UTC(2026, 9, 25, 18, 42);

export const SEED_HOST = {
	threads: 12,
	memoryMiB: 32 * 1024,
	/** 931 GB pool, 412 GB used. */
	poolBytes: 931_000_000_000,
	poolUsedBytes: 412_000_000_000,
} as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface SeedVolume {
	name: string;
	pool: "neo-vms" | "neo-iso";
	capacityBytes: number;
	allocationBytes: number;
	format: "qcow2" | "raw";
	mtime: number;
}

export interface SeedMachine {
	detail: MachineDetail;
	snapshots: Snapshot[];
	volume: SeedVolume;
}

const POOL_DIR = "/var/lib/libvirt/images/neo-vms";
const ISO_DIR = "/var/lib/libvirt/images/neo-iso";

function machine(input: {
	name: string;
	uuid: string;
	preset: "linux" | "windows11" | "other";
	osLabel: string;
	state: "running" | "stopped";
	vcpus: number;
	memoryGiB: number;
	diskGiB: number;
	allocGiB: number;
	ip: string | null;
	mac: string;
	autostart: boolean;
	firmware: "uefi" | "uefi-secure";
	tpm: boolean;
	keymap: "de" | "en-us";
	cpuPercent: number | null;
	memoryUsedMiB: number | null;
	uptimeMs: number | null;
	/** A stopped machine: how long before `now` it stopped. */
	stoppedAgoMs?: number;
	cdrom: string | null;
	now: number;
	created: number;
}): SeedMachine {
	const volume = `${input.name}-disk0.qcow2`;
	const capacityBytes = input.diskGiB * GIB;
	const allocationBytes = input.allocGiB * GIB;
	const running = input.state === "running";
	const detail: MachineDetail = {
		id: input.uuid,
		name: input.name,
		title: null,
		managed: true,
		preset: input.preset,
		os: {
			family:
				input.preset === "windows11"
					? "windows"
					: input.preset === "linux"
						? "linux"
						: "other",
			label: input.osLabel,
		},
		state: input.state,
		pausedReason: null,
		busy: null,
		vcpus: input.vcpus,
		memoryMiB: input.memoryGiB * 1024,
		maxMemoryMiB: input.memoryGiB * 1024,
		diskCapacityBytes: capacityBytes,
		diskAllocationBytes: allocationBytes,
		ip: running ? input.ip : null,
		ipSource: running && input.ip ? "agent" : null,
		autostart: input.autostart,
		firmware: input.firmware,
		tpm: input.tpm,
		startedAt:
			running && input.uptimeMs !== null ? input.now - input.uptimeMs : null,
		stoppedAt:
			!running && input.stoppedAgoMs !== undefined
				? input.now - input.stoppedAgoMs
				: null,
		cpuPercent: running ? input.cpuPercent : null,
		memoryUsedMiB: running ? input.memoryUsedMiB : null,
		box: "local",
		offline: false,
		arch: "x86_64",
		machineType: "q35",
		cpuModel: "host-passthrough",
		disks: [
			{
				target: "vda",
				bus: "virtio",
				pool: "neo-vms",
				volume,
				path: `${POOL_DIR}/${volume}`,
				format: "qcow2",
				capacityBytes,
				allocationBytes,
				readonly: false,
			},
		],
		cdroms: input.cdrom
			? [
					{
						target: "sda",
						bus: "sata",
						image: { pool: "neo-iso", volume: input.cdrom },
						path: `${ISO_DIR}/${input.cdrom}`,
					},
				]
			: [],
		nics: [
			{
				mac: input.mac,
				model: "virtio",
				source: { kind: "bridge", bridge: "br0" },
				hostDevice: null,
			},
		],
		keymap: input.keymap,
		video: "virtio",
		clipboard: input.preset === "linux",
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
	return {
		detail,
		snapshots: [],
		volume: {
			name: volume,
			pool: "neo-vms",
			capacityBytes,
			allocationBytes,
			format: "qcow2",
			mtime: input.created,
		},
	};
}

export function seedMachines(now: number): SeedMachine[] {
	const dev = machine({
		name: "dev-debian-01",
		uuid: "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01",
		preset: "linux",
		osLabel: "Debian 13",
		state: "running",
		vcpus: 4,
		memoryGiB: 8,
		diskGiB: 100,
		allocGiB: 60,
		ip: "192.168.1.41",
		mac: "52:54:00:4a:1c:07",
		autostart: true,
		firmware: "uefi",
		tpm: false,
		keymap: "de",
		cpuPercent: 8,
		memoryUsedMiB: 3174,
		uptimeMs: 6 * DAY + 2 * HOUR,
		cdrom: null,
		now,
		created: Date.UTC(2026, 9, 12),
	});
	const win = machine({
		name: "win11-desktop",
		uuid: "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02",
		preset: "windows11",
		osLabel: "Windows 11 Pro",
		state: "running",
		vcpus: 6,
		memoryGiB: 12,
		diskGiB: 160,
		allocGiB: 100,
		ip: "192.168.1.42",
		mac: "52:54:00:9e:61:b3",
		autostart: false,
		firmware: "uefi-secure",
		tpm: true,
		keymap: "de",
		cpuPercent: 14,
		memoryUsedMiB: 8602,
		uptimeMs: 2 * DAY + 9 * HOUR,
		cdrom: "virtio-win-0.1.266.iso",
		now,
		created: Date.UTC(2026, 9, 10),
	});
	const haos = machine({
		name: "haos",
		uuid: "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a03",
		preset: "other",
		osLabel: "Home Assistant OS",
		state: "stopped",
		vcpus: 2,
		memoryGiB: 4,
		diskGiB: 20,
		allocGiB: 14,
		ip: null,
		mac: "52:54:00:21:d4:5e",
		autostart: false,
		firmware: "uefi",
		tpm: false,
		keymap: "en-us",
		cpuPercent: null,
		memoryUsedMiB: null,
		uptimeMs: null,
		stoppedAgoMs: 2 * DAY,
		cdrom: null,
		now,
		created: Date.UTC(2026, 8, 28),
	});
	dev.snapshots = [
		{
			name: "before-docker",
			description: "Clean system before installing docker-ce",
			createdAt: SEED_NOW - (11 * 1440 + 342) * 60_000,
			state: "shutoff",
			includesMemory: false,
			kind: "internal",
			parent: null,
			current: false,
			sizeBytes: null,
			memoryBytes: null,
		},
		{
			name: "pre-upgrade",
			description: "Before apt full-upgrade to 13.1",
			createdAt: SEED_NOW - 40 * 60_000,
			state: "running",
			includesMemory: true,
			kind: "internal",
			parent: "before-docker",
			current: true,
			sizeBytes: null,
			memoryBytes: null,
		},
	];
	win.snapshots = [
		{
			name: "fresh-install",
			description: "After first boot, drivers installed",
			createdAt: SEED_NOW - (13 * 1440 + 100) * 60_000,
			state: "shutoff",
			includesMemory: false,
			kind: "internal",
			parent: null,
			current: true,
			sizeBytes: null,
			memoryBytes: null,
		},
	];
	return [dev, win, haos];
}

/**
 * The machines of the second box of the dev loop (`NEO_MOCK_BOX=1`): two of their own, with names, UUIDs and MAC addresses that the
 * machines of box 1 do not have, so that the panel lists every machine once and a move between the boxes has room to happen.
 */
export function seedBoxTwoMachines(now: number): SeedMachine[] {
	const media = machine({
		name: "media-server",
		uuid: "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0b01",
		preset: "linux",
		osLabel: "Debian 13",
		state: "running",
		vcpus: 2,
		memoryGiB: 4,
		diskGiB: 60,
		allocGiB: 22,
		ip: "192.168.1.51",
		mac: "02:00:00:00:b2:01",
		autostart: true,
		firmware: "uefi",
		tpm: false,
		keymap: "de",
		cpuPercent: 5,
		memoryUsedMiB: 1800,
		uptimeMs: 3 * DAY,
		cdrom: null,
		now,
		created: Date.UTC(2026, 10, 2),
	});
	const lab = machine({
		name: "test-lab",
		uuid: "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0b02",
		preset: "linux",
		osLabel: "Ubuntu 24.04",
		state: "stopped",
		vcpus: 2,
		memoryGiB: 2,
		diskGiB: 30,
		allocGiB: 6,
		ip: null,
		mac: "02:00:00:00:b2:02",
		autostart: false,
		firmware: "uefi",
		tpm: false,
		keymap: "en-us",
		cpuPercent: null,
		memoryUsedMiB: null,
		uptimeMs: null,
		stoppedAgoMs: DAY,
		cdrom: null,
		now,
		created: Date.UTC(2026, 10, 9),
	});
	return [media, lab];
}

/** The six images of the dummy's `ISOS`, in `neo-iso`. */
export function seedIsos(): SeedVolume[] {
	const iso = (name: string, gb: number, added: number): SeedVolume => {
		const bytes = Math.round(gb * 1e9);
		return {
			name,
			pool: "neo-iso",
			capacityBytes: bytes,
			allocationBytes: bytes,
			format: "raw",
			mtime: added,
		};
	};
	return [
		iso("debian-13.1.0-amd64-netinst.iso", 0.79, Date.UTC(2026, 9, 10)),
		iso("ubuntu-24.04.3-live-server-amd64.iso", 2.9, Date.UTC(2026, 9, 3)),
		iso("Win11_24H2_English_x64.iso", 5.4, Date.UTC(2026, 9, 9)),
		iso("virtio-win-0.1.266.iso", 0.7, Date.UTC(2026, 9, 9)),
		iso("haos_ova-14.0.qcow2.xz", 0.46, Date.UTC(2026, 8, 28)),
		iso("memtest86-plus-7.20.iso", 0.02, Date.UTC(2026, 8, 12)),
	];
}

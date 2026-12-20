import type { DomainSpec } from "../../ports.js";

const base: DomainSpec = {
	name: "dev-box",
	uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a70",
	title: null,
	arch: "x86_64",
	accel: "kvm",
	preset: "linux",
	vcpus: 2,
	memoryMiB: 2048,
	maxMemoryMiB: 2048,
	firmware: { kind: "uefi", secureBoot: false },
	tpm: false,
	disks: [
		{
			target: "vda",
			bus: "virtio",
			pool: "neo-vms",
			volume: "dev-box-disk0.qcow2",
			format: "qcow2",
		},
	],
	cdroms: [],
	nics: [
		{
			mac: "52:54:00:12:34:56",
			model: "virtio",
			source: { kind: "bridge", bridge: "br0" },
		},
	],
	keymap: "en-us",
	video: "virtio",
	bootOrder: ["disk"],
	clipboard: true,
	createdAt: 1793000000000,
};

/** The specs behind the golden files in `__golden__/`: one per preset and architecture, plus the odd corners. */
export const GOLDEN_SPECS: Record<string, DomainSpec> = {
	"linux-x86_64-kvm.xml": {
		...base,
		title: "Dev box",
		keymap: "de",
		cdroms: [
			{
				target: "sda",
				image: { pool: "neo-iso", volume: "debian-13.1.0-amd64-netinst.iso" },
			},
		],
		bootOrder: ["cdrom", "disk"],
	},
	"linux-aarch64-tcg.xml": {
		...base,
		arch: "aarch64",
		accel: "tcg",
		nics: [
			{ mac: "52:54:00:12:34:57", model: "virtio", source: { kind: "nat" } },
		],
		cdroms: [
			{
				target: "sda",
				image: { pool: "neo-iso", volume: "debian-13.1.0-arm64-netinst.iso" },
			},
		],
		bootOrder: ["cdrom", "disk"],
	},
	"windows11-x86_64-kvm.xml": {
		...base,
		name: "win11-desktop",
		preset: "windows11",
		vcpus: 6,
		memoryMiB: 12288,
		maxMemoryMiB: 12288,
		firmware: { kind: "uefi", secureBoot: true },
		tpm: true,
		disks: [
			{
				target: "sda",
				bus: "sata",
				pool: "neo-vms",
				volume: "win11-desktop-disk0.qcow2",
				format: "qcow2",
			},
		],
		cdroms: [
			{
				target: "sdb",
				image: { pool: "neo-iso", volume: "Win11_24H2_English_x64.iso" },
			},
			{
				target: "sdc",
				image: { pool: "neo-iso", volume: "virtio-win-0.1.266.iso" },
			},
		],
		nics: [
			{
				mac: "52:54:00:12:34:58",
				model: "e1000e",
				source: { kind: "bridge", bridge: "br0" },
			},
		],
		video: "vga",
		keymap: "de-ch",
		clipboard: false,
		bootOrder: ["cdrom", "disk"],
	},
	"other-x86_64-bios.xml": {
		...base,
		name: "haos",
		preset: "other",
		firmware: { kind: "bios" },
		disks: [
			{
				target: "vda",
				bus: "virtio",
				pool: "neo-vms",
				volume: "haos-disk0.qcow2",
				format: "qcow2",
			},
			{
				target: "sdb",
				bus: "sata",
				pool: "neo-vms",
				volume: "haos-disk1.qcow2",
				format: "qcow2",
			},
		],
		clipboard: false,
		bootOrder: ["disk", "network"],
	},
	"other-aarch64-tcg.xml": {
		...base,
		name: "pi-guest",
		arch: "aarch64",
		accel: "tcg",
		preset: "other",
		vcpus: 1,
		memoryMiB: 1024,
		maxMemoryMiB: 2048,
		nics: [
			{ mac: "52:54:00:12:34:59", model: "virtio", source: { kind: "nat" } },
		],
		clipboard: false,
	},
	"nat-cdrom-x86_64.xml": {
		...base,
		accel: "tcg",
		nics: [
			{ mac: "52:54:00:12:34:5a", model: "virtio", source: { kind: "nat" } },
		],
		cdroms: [
			{ target: "sda", image: { pool: "neo-nas", volume: "archlinux.iso" } },
			{ target: "sdb", image: null },
		],
		bootOrder: ["cdrom", "disk"],
	},
	"clone-nvram-template.xml": {
		...base,
		name: "dev-box-copy",
		uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a71",
		firmware: {
			kind: "uefi",
			secureBoot: false,
			nvramTemplate: "/var/lib/libvirt/qemu/nvram/dev-box_VARS.qcow2",
		},
		disks: [
			{
				target: "vda",
				bus: "virtio",
				pool: "neo-vms",
				volume: "dev-box-copy-disk0.qcow2",
				format: "qcow2",
			},
		],
		nics: [
			{
				mac: "52:54:00:12:34:5b",
				model: "virtio",
				source: { kind: "bridge", bridge: "br0" },
			},
		],
	},
};

export const BASE_SPEC = base;

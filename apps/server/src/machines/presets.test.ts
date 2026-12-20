import { buildDomainXml, type VmCapabilities } from "@neo/host";
import type { CreateMachineInput } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { specFor, VIRTIO_WIN_ISO } from "./presets.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a99";
const NOW = 1_800_000_000_000;

const x86: VmCapabilities = {
	arch: "x86_64",
	accel: "kvm",
	libvirtVersion: "11.3.0",
	qemuVersion: "10.0.0",
	hostThreads: 8,
	hostMemoryMiB: 16384,
	bridges: ["br0"],
	natAvailable: true,
	presets: ["linux", "windows11", "other"],
	secureBoot: true,
	tpmLiveSnapshots: false,
};
const arm: VmCapabilities = {
	...x86,
	arch: "aarch64",
	accel: "tcg",
	presets: ["linux", "other"],
	secureBoot: false,
};

const input = (over: Partial<CreateMachineInput> = {}): CreateMachineInput => ({
	opId: "11111111-1111-4111-8111-111111111111",
	name: "dev-box",
	preset: "linux",
	source: { kind: "iso", image: { pool: "neo-iso", volume: "debian.iso" } },
	vcpus: 2,
	memoryMiB: 2048,
	diskGiB: 40,
	diskBus: "virtio",
	network: { kind: "bridge", bridge: "br0" },
	startAfter: true,
	...over,
});

describe("specFor", () => {
	test("linux: UEFI, no TPM, virtio disk and adapter, clipboard, boots the CD first", () => {
		const spec = specFor(input(), x86, NOW, UUID);
		expect(spec).toMatchObject({
			name: "dev-box",
			uuid: UUID,
			arch: "x86_64",
			accel: "kvm",
			preset: "linux",
			vcpus: 2,
			memoryMiB: 2048,
			maxMemoryMiB: 2048,
			firmware: { kind: "uefi", secureBoot: false },
			tpm: false,
			keymap: "en-us",
			video: "virtio",
			clipboard: true,
			bootOrder: ["cdrom", "disk"],
			createdAt: NOW,
			title: null,
		});
		expect(spec.disks).toEqual([
			{
				target: "vda",
				bus: "virtio",
				pool: "neo-vms",
				volume: "dev-box-disk0.qcow2",
				format: "qcow2",
			},
		]);
		expect(spec.cdroms).toEqual([
			{ target: "sda", image: { pool: "neo-iso", volume: "debian.iso" } },
		]);
		expect(spec.nics).toEqual([
			{
				mac: expect.stringMatching(
					/^52:54:00:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}$/,
				),
				model: "virtio",
				source: { kind: "bridge", bridge: "br0" },
			},
		]);
	});

	test("windows11: secure UEFI, TPM, e1000e, vga, the virtio drivers as a second CD when they exist", () => {
		const spec = specFor(
			input({
				preset: "windows11",
				diskBus: "sata",
				source: {
					kind: "iso",
					image: { pool: "neo-iso", volume: "Win11.iso" },
				},
			}),
			x86,
			NOW,
			UUID,
			{ virtioWin: true },
		);
		expect(spec).toMatchObject({
			firmware: { kind: "uefi", secureBoot: true },
			tpm: true,
			video: "vga",
			clipboard: false,
		});
		expect(spec.nics[0]?.model).toBe("e1000e");
		expect(spec.disks[0]).toMatchObject({ target: "sda", bus: "sata" });
		expect(spec.cdroms).toEqual([
			{ target: "sdb", image: { pool: "neo-iso", volume: "Win11.iso" } },
			{ target: "sdc", image: { pool: "neo-iso", volume: VIRTIO_WIN_ISO } },
		]);
	});

	test("windows11 without the virtio drivers has one CD", () => {
		const spec = specFor(input({ preset: "windows11" }), x86, NOW, UUID);
		expect(spec.cdroms).toHaveLength(1);
	});

	test("windows11 on aarch64 is INVALID", () => {
		expect(() =>
			specFor(input({ preset: "windows11" }), arm, NOW, UUID),
		).toThrow(
			expect.objectContaining({
				code: "INVALID",
				message: "Windows 11 needs an x86_64 host",
			}),
		);
	});

	test("other: BIOS on x86_64, UEFI on aarch64, no TPM", () => {
		expect(specFor(input({ preset: "other" }), x86, NOW, UUID)).toMatchObject({
			firmware: { kind: "bios" },
			tpm: false,
			clipboard: false,
		});
		expect(specFor(input({ preset: "other" }), arm, NOW, UUID)).toMatchObject({
			firmware: { kind: "uefi", secureBoot: false },
			arch: "aarch64",
			accel: "tcg",
		});
	});

	test("a blank or imported disk boots from the disk and has no CD", () => {
		for (const source of [
			{ kind: "blank" as const },
			{
				kind: "import" as const,
				image: { pool: "neo-iso" as const, volume: "a.qcow2" },
			},
		]) {
			const spec = specFor(input({ source }), x86, NOW, UUID);
			expect(spec.bootOrder).toEqual(["disk"]);
			expect(spec.cdroms).toEqual([]);
		}
	});

	test("the MAC of the input is kept and NAT is NAT", () => {
		const spec = specFor(
			input({ mac: "52:54:00:aa:bb:cc", network: { kind: "nat" } }),
			x86,
			NOW,
			UUID,
		);
		expect(spec.nics[0]).toMatchObject({
			mac: "52:54:00:aa:bb:cc",
			source: { kind: "nat" },
		});
	});

	test("NVMe is refused, an unavailable preset is refused", () => {
		expect(() => specFor(input({ diskBus: "nvme" }), x86, NOW, UUID)).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(() =>
			specFor(input(), { ...x86, presets: ["other"] }, NOW, UUID),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
	});

	test("a clone keeps the source's firmware and disks, uses its NVRAM as template, has no CD and a new MAC", () => {
		const spec = specFor(
			input({ source: { kind: "clone", from: "src" }, startAfter: false }),
			x86,
			NOW,
			UUID,
			{
				clone: {
					firmware: "uefi-secure",
					tpm: true,
					nvramTemplate: "/var/lib/libvirt/qemu/nvram/src_VARS.qcow2",
					disks: [
						{ target: "sda", bus: "sata" },
						{ target: "vdb", bus: "virtio" },
					],
					volumes: ["dev-box-disk0.qcow2", "dev-box-disk1.qcow2"],
				},
			},
		);
		expect(spec).toMatchObject({
			firmware: {
				kind: "uefi",
				secureBoot: true,
				nvramTemplate: "/var/lib/libvirt/qemu/nvram/src_VARS.qcow2",
			},
			tpm: true,
			cdroms: [],
			bootOrder: ["disk"],
		});
		expect(spec.disks.map((d) => [d.target, d.volume])).toEqual([
			["sda", "dev-box-disk0.qcow2"],
			["vdb", "dev-box-disk1.qcow2"],
		]);
	});

	test("a clone of a BIOS machine is BIOS; a clone without its source description is INVALID", () => {
		const bios = specFor(
			input({ source: { kind: "clone", from: "src" }, preset: "other" }),
			x86,
			NOW,
			UUID,
			{
				clone: {
					firmware: "bios",
					tpm: false,
					disks: [{ target: "vda", bus: "virtio" }],
					volumes: ["dev-box-disk0.qcow2"],
				},
			},
		);
		expect(bios.firmware).toEqual({ kind: "bios" });
		expect(() =>
			specFor(
				input({ source: { kind: "clone", from: "src" } }),
				x86,
				NOW,
				UUID,
			),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
	});

	test("every preset on every architecture builds valid libvirt XML", () => {
		for (const caps of [x86, arm])
			for (const preset of caps.presets)
				for (const source of [
					{ kind: "blank" as const },
					{
						kind: "iso" as const,
						image: { pool: "neo-iso" as const, volume: "a.iso" },
					},
				]) {
					const spec = specFor(input({ preset, source }), caps, NOW, UUID, {
						virtioWin: true,
					});
					expect(buildDomainXml(spec)).toContain("<domain");
				}
	});

	test("random MACs differ", () => {
		const a = specFor(input(), x86, NOW, UUID).nics[0]?.mac;
		const b = specFor(input(), x86, NOW, UUID).nics[0]?.mac;
		expect(a).not.toBe(b);
	});
});

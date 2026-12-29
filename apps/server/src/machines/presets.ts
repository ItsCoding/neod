import { randomBytes } from "node:crypto";
import type { DomainSpec, VmCapabilities } from "@neo/host";
import {
	type BootDevice,
	type CreateMachineInput,
	type DiskBus,
	type Firmware,
	type ImageRef,
	NeoError,
	poolOfPlace,
} from "@neo/shared";

/** The library image whose drivers a Windows installer needs to see its virtio disk. */
export const VIRTIO_WIN_ISO = "virtio-win-0.1.266.iso";

/** What `specFor` cannot know from the input alone. */
export interface SpecExtras {
	/** `virtio-win-0.1.266.iso` is in `neo-iso`: a Windows machine gets it as a second CD. */
	virtioWin?: boolean;
	/** A clone looks like its source: same firmware, same disks, a fresh TPM state. */
	clone?: {
		firmware: Firmware;
		tpm: boolean;
		/** The source's NVRAM file, used as the template of the new one so boot entries carry over. */
		nvramTemplate?: string;
		/** `format` is what the source's definition says (the copy keeps it); qcow2 when not given. */
		disks: { target: string; bus: DiskBus; format?: "qcow2" | "raw" }[];
		volumes: string[];
	};
	/**
	 * The CD neod made for the first start (`images/seed.ts`). It gets a drive of its own behind a free one: the owner's drive is the first
	 * of a machine, and an ISO file put into that one must not push neod's CD out.
	 */
	seed?: ImageRef;
}

const invalid = (message: string): never => {
	throw new NeoError("INVALID", message);
};

function randomMac(): string {
	return `52:54:00:${randomBytes(3)
		.toString("hex")
		.replace(/(..)(..)(..)/, "$1:$2:$3")}`;
}

/** First free drive name with this prefix, `sda` before `sdb`. */
function nextDrive(prefix: "vd" | "sd", used: Set<string>): string {
	for (let i = 0; i < 26; i++) {
		const name = `${prefix}${String.fromCharCode(97 + i)}`;
		if (!used.has(name)) {
			used.add(name);
			return name;
		}
	}
	return invalid("This machine has no free drive slot left");
}

/** Whether a machine made with this preset (not a clone) boots with BIOS: then it has no UEFI variables file. */
export const presetIsBios = (
	preset: CreateMachineInput["preset"],
	caps: Pick<VmCapabilities, "arch">,
): boolean => preset === "other" && caps.arch === "x86_64";

/**
 * The machine a create request describes. Pure: the host's abilities (`caps`), the clock and the new uuid come in as
 * arguments. The presets are the product's choices: Linux (UEFI, virtio, clipboard), Windows 11 (secure UEFI, TPM,
 * e1000e adapter that needs no driver during setup, `vga` video, the virtio drivers as a second CD), other (BIOS on
 * x86_64 where old systems expect it, UEFI on aarch64).
 */
export function specFor(
	input: CreateMachineInput,
	caps: VmCapabilities,
	now: number,
	uuid: string,
	extras: SpecExtras = {},
): DomainSpec {
	if (!caps.presets.includes(input.preset))
		invalid(
			input.preset === "windows11"
				? "Windows 11 needs an x86_64 host"
				: "This preset is not available on this host",
		);
	if (input.diskBus === "nvme")
		invalid(
			"NVMe disks are not available: libvirt 11 cannot attach an emulated NVMe disk to a machine",
		);
	const clone = input.source.kind === "clone" ? extras.clone : undefined;
	if (input.source.kind === "clone" && !clone)
		invalid("A clone needs to know its source machine");

	const windows = input.preset === "windows11";
	let firmware: DomainSpec["firmware"];
	let tpm: boolean;
	if (clone) {
		tpm = clone.tpm;
		firmware =
			clone.firmware === "bios"
				? { kind: "bios" }
				: {
						kind: "uefi",
						secureBoot: clone.firmware === "uefi-secure",
						...(clone.nvramTemplate !== undefined
							? { nvramTemplate: clone.nvramTemplate }
							: {}),
					};
	} else if (windows) {
		tpm = true;
		firmware = { kind: "uefi", secureBoot: true };
	} else {
		tpm = false;
		firmware = presetIsBios(input.preset, caps)
			? { kind: "bios" }
			: { kind: "uefi", secureBoot: false };
	}

	const pool = poolOfPlace(input.place ?? "system");
	// Drives: the disk(s) first, then CD drives after them (`sda` for a virtio disk, `sdb` after a SATA one).
	const used = new Set<string>();
	const disks: DomainSpec["disks"] = clone
		? clone.disks.map((d, i) => {
				used.add(d.target);
				return {
					target: d.target,
					bus: d.bus,
					pool,
					volume: clone.volumes[i] as string,
					format: d.format ?? "qcow2",
				};
			})
		: [
				{
					target: nextDrive(input.diskBus === "virtio" ? "vd" : "sd", used),
					bus: input.diskBus,
					pool,
					volume: `${input.name}-disk0.qcow2`,
					format: "qcow2" as const,
				},
			];

	const cdroms: DomainSpec["cdroms"] = [];
	if (input.source.kind === "iso") {
		cdroms.push({
			target: nextDrive("sd", used),
			image: input.source.image satisfies ImageRef,
		});
		if (windows && extras.virtioWin)
			cdroms.push({
				target: nextDrive("sd", used),
				image: { pool: "neo-iso", volume: VIRTIO_WIN_ISO },
			});
	}
	if (extras.seed)
		cdroms.push(
			{ target: nextDrive("sd", used), image: null },
			{ target: nextDrive("sd", used), image: extras.seed },
		);

	const bootOrder: BootDevice[] =
		input.source.kind === "iso" ? ["cdrom", "disk"] : ["disk"];

	return {
		name: input.name,
		uuid,
		title: null,
		arch: caps.arch,
		accel: caps.accel,
		preset: input.preset,
		vcpus: input.vcpus,
		memoryMiB: input.memoryMiB,
		maxMemoryMiB: input.memoryMiB,
		firmware,
		tpm,
		disks,
		cdroms,
		nics: [
			{
				mac: input.mac ?? randomMac(),
				model: windows ? "e1000e" : "virtio",
				source:
					input.network.kind === "bridge"
						? { kind: "bridge", bridge: input.network.bridge }
						: { kind: "nat" },
			},
		],
		keymap: "en-us",
		video: windows ? "vga" : "virtio",
		bootOrder,
		clipboard: input.preset === "linux",
		createdAt: now,
	};
}

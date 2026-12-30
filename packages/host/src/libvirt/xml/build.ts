import {
	BootDevice,
	DiskTarget,
	DisplayName,
	DriveTarget,
	ImageRef,
	IsoName,
	isNasPool,
	Keymap,
	MacAddress,
	MachineName,
	NeoError,
	NormalisedAbsolutePath,
	VideoModel,
	VmPoolName,
	vmPoolDir,
} from "@neo/shared";
import type { DomainSpec } from "../../ports.js";
import { NEO_XMLNS, POOL_DIRS } from "../parse.js";
import { isAmbiguousDomainRef } from "../virsh.js";
import { escapeXml } from "./escape.js";
import { firmwarePaths, NVRAM_DIR } from "./firmware.js";

const BRIDGE_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,14}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const e = escapeXml;

function invalid(message: string): never {
	throw new NeoError("INVALID", message);
}

/** Anything with a zod-style `safeParse` (the schemas of @neo/shared). */
function check(
	schema: { safeParse(value: unknown): { success: boolean } },
	value: unknown,
	what: string,
): void {
	if (!schema.safeParse(value).success) invalid(`Invalid ${what}`);
}

function integer(value: unknown, min: number, max: number, what: string): void {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < min ||
		value > max
	)
		invalid(`Invalid ${what}`);
}

const BUS_PREFIX = { virtio: "vd", sata: "sd" } as const;

/** Everything about a spec that can be refused before any XML is written. */
function validate(spec: DomainSpec): void {
	check(MachineName, spec.name, "machine name");
	// virsh would read such a name as a domain id or a UUID.
	if (isAmbiguousDomainRef(spec.name))
		invalid("A machine name cannot be only digits or look like a UUID");
	if (!UUID.test(spec.uuid)) invalid("Invalid uuid");
	// These land in attributes unchanged: only the known values pass.
	if (spec.arch !== "x86_64" && spec.arch !== "aarch64")
		invalid("Unknown architecture");
	if (spec.accel !== "kvm" && spec.accel !== "tcg")
		invalid("Unknown acceleration");
	if (spec.title !== null) check(DisplayName, spec.title, "title");
	integer(spec.vcpus, 1, 64, "vCPU count");
	integer(spec.memoryMiB, 64, 1_048_576, "memory size");
	integer(spec.maxMemoryMiB, 64, 1_048_576, "maximum memory");
	if (spec.maxMemoryMiB < spec.memoryMiB)
		invalid("The maximum memory must not be below the memory");
	integer(spec.createdAt, 0, Number.MAX_SAFE_INTEGER, "creation time");
	check(Keymap, spec.keymap, "keymap");
	check(VideoModel, spec.video, "video model");
	if (spec.bootOrder.length > 3) invalid("Invalid boot order");
	for (const device of spec.bootOrder) check(BootDevice, device, "boot device");
	if (new Set(spec.bootOrder).size !== spec.bootOrder.length)
		invalid("The boot order repeats a device");

	if (spec.preset === "windows11" && spec.arch !== "x86_64")
		invalid("Windows 11 needs an x86_64 host");
	if (spec.firmware.kind === "bios" && spec.arch === "aarch64")
		invalid("BIOS is not available on aarch64");
	if (spec.firmware.kind === "uefi") {
		if (spec.firmware.secureBoot && spec.arch !== "x86_64")
			invalid("Secure Boot is only available on x86_64");
		if (spec.firmware.nvramTemplate !== undefined)
			check(
				NormalisedAbsolutePath,
				spec.firmware.nvramTemplate,
				"NVRAM template path",
			);
	} else if (spec.preset === "windows11") {
		invalid("Windows 11 needs UEFI");
	}

	const targets = new Set<string>();
	const claim = (target: string) => {
		if (targets.has(target)) invalid(`The drive ${target} is used twice`);
		targets.add(target);
	};
	for (const disk of spec.disks) {
		if (disk.bus === "nvme")
			invalid(
				"NVMe disks are not available: libvirt 11 cannot attach an emulated NVMe disk to a machine",
			);
		check(DiskTarget, disk.target, "disk target");
		check(IsoName, disk.volume, "disk volume name");
		check(VmPoolName, disk.pool, "disk pool");
		if (!disk.target.startsWith(BUS_PREFIX[disk.bus]))
			invalid(`The disk ${disk.target} does not fit the ${disk.bus} bus`);
		claim(disk.target);
	}
	for (const cd of spec.cdroms) {
		check(DriveTarget, cd.target, "CD drive target");
		if (cd.image !== null) check(ImageRef, cd.image, "image");
		claim(cd.target);
	}
	for (const disk of spec.disks)
		if (disk.bus !== "virtio" && disk.bus !== "sata")
			invalid("Unknown disk bus");
	for (const nic of spec.nics)
		if (nic.model !== "virtio" && nic.model !== "e1000e")
			invalid("Unknown network adapter model");
	for (const disk of spec.disks)
		if (disk.format !== "qcow2" && disk.format !== "raw")
			invalid("Unknown disk format");
	if (spec.nics.length === 0) invalid("A machine needs a network adapter");
	const macs = new Set<string>();
	for (const nic of spec.nics) {
		check(MacAddress, nic.mac, "MAC address");
		if (macs.has(nic.mac)) invalid(`The MAC address ${nic.mac} is used twice`);
		macs.add(nic.mac);
		if (nic.source.kind === "bridge" && !BRIDGE_NAME.test(nic.source.bridge))
			invalid("Invalid bridge name");
	}
	if (spec.disks.length === 0) invalid("A machine needs a disk");
}

/** The device that takes `<boot order='n'/>`: the first disk, the first CD drive, the first network adapter. */
function bootOf(spec: DomainSpec): {
	disk: number;
	cdrom: number;
	network: number;
} {
	const at = (device: BootDevice) => {
		const i = spec.bootOrder.indexOf(device);
		return i < 0 ? 0 : i + 1;
	};
	return { disk: at("disk"), cdrom: at("cdrom"), network: at("network") };
}

const boot = (n: number, first: boolean) =>
	first && n > 0 ? `\n      <boot order='${n}'/>` : "";

/**
 * One `<disk device='disk'>` for a volume of the machine pool (also what 2a.12 hot-plugs). It is written as a plain
 * file in the pool's directory, not as `type='volume'`: libvirt cannot revert an external snapshot of a disk that
 * names a pool volume ("source disk is not a regular file"), and the path of a volume of a directory pool is fixed (L15).
 */
export function diskDeviceXml(
	d: DomainSpec["disks"][number],
	bootOrder = 0,
): string {
	// The name becomes part of a path: nothing but a plain file name may get here.
	check(IsoName, d.volume, "disk volume name");
	return `    <disk type='file' device='disk'>
      <driver name='qemu' type='${d.format}' discard='unmap'/>
      <source file='${e(vmPoolDir(d.pool))}/${e(d.volume)}'/>
      <target dev='${e(d.target)}' bus='${d.bus}'/>${boot(bootOrder, true)}
    </disk>`;
}

/** The bus of CD drives: SATA on x86, virtio-scsi on aarch64 (the `virt` machine has no SATA controller). */
export const cdromBus = (arch: "x86_64" | "aarch64" | "other") =>
	arch === "aarch64" ? "scsi" : "sata";

/**
 * One `<disk device='cdrom'>`. A drive (empty, or with a `neo-iso` image) is written as a plain file in the pool's
 * directory, like the machine disks: libvirt stores the definition in every snapshot and cannot revert an external
 * snapshot of a machine that has a volume source in it, so a `type='volume'` CD needed an eject around each snapshot. A
 * `neo-nas` image stays a pool volume (its directory is the owner's and not fixed) and keeps its label (`relabel='no'`).
 */
export function cdromDeviceXml(
	cd: { target: string; image: ImageRef | null },
	bus: "sata" | "scsi",
	bootOrder = 0,
): string {
	let source = "";
	let type = "file";
	if (cd.image) {
		const { pool, volume } = cd.image;
		// The name becomes part of a path (and of a pool lookup): nothing but a plain file name may get here.
		check(IsoName, volume, "image name");
		if (isNasPool(pool)) {
			type = "volume";
			source = `\n      <source pool='${e(pool)}' volume='${e(volume)}'>\n        <seclabel model='dac' relabel='no'/>\n      </source>`;
		} else {
			source = `\n      <source file='${e(POOL_DIRS[pool])}/${e(volume)}'/>`;
		}
	}
	return `    <disk type='${type}' device='cdrom'>
      <driver name='qemu' type='raw'/>${source}
      <target dev='${e(cd.target)}' bus='${bus}'/>
      <readonly/>${boot(bootOrder, true)}
    </disk>`;
}

function diskXml(spec: DomainSpec, boots: ReturnType<typeof bootOf>): string[] {
	return spec.disks.map((d, i) => diskDeviceXml(d, i === 0 ? boots.disk : 0));
}

function cdromXml(
	spec: DomainSpec,
	boots: ReturnType<typeof bootOf>,
): string[] {
	const bus = cdromBus(spec.arch);
	return spec.cdroms.map((cd, i) =>
		cdromDeviceXml(cd, bus, i === 0 ? boots.cdrom : 0),
	);
}

function nicXml(spec: DomainSpec, boots: ReturnType<typeof bootOf>): string[] {
	return spec.nics.map((nic, i) => {
		const source =
			nic.source.kind === "bridge"
				? `    <interface type='bridge'>\n      <mac address='${e(nic.mac)}'/>\n      <source bridge='${e(nic.source.bridge)}'/>`
				: `    <interface type='network'>\n      <mac address='${e(nic.mac)}'/>\n      <source network='default'/>`;
		return `${source}
      <model type='${nic.model}'/>${boot(boots.network, i === 0)}
    </interface>`;
	});
}

/**
 * The domain XML for a spec (L3, L4, L10, L14). The builder renders what the spec says; the presets that decide
 * the spec are 2a.11's. Every value is validated first (INVALID) and escaped once more on the way in.
 */
export function buildDomainXml(spec: DomainSpec): string {
	validate(spec);
	const x86 = spec.arch === "x86_64";
	const windows = spec.preset === "windows11";
	const boots = bootOf(spec);

	let os: string;
	let secure = false;
	if (spec.firmware.kind === "uefi") {
		const paths = firmwarePaths(spec.arch, spec.firmware.secureBoot);
		secure = paths.secure;
		const template = spec.firmware.nvramTemplate ?? paths.vars;
		os = `    <loader readonly='yes'${secure ? " secure='yes'" : ""} type='pflash' format='raw'>${e(paths.loader)}</loader>
    <nvram template='${e(template)}' templateFormat='qcow2' format='qcow2'>${e(`${NVRAM_DIR}/${spec.name}_VARS.qcow2`)}</nvram>
`;
	} else {
		os = "";
	}

	const features = x86
		? `    <acpi/>
    <apic/>${
			windows
				? `
    <hyperv mode='custom'>
      <relaxed state='on'/>
      <vapic state='on'/>
      <spinlocks state='on' retries='8191'/>
    </hyperv>`
				: ""
		}${secure ? "\n    <smm state='on'/>" : ""}`
		: `    <acpi/>
    <gic version='3'/>`;

	const cpu =
		spec.accel === "kvm"
			? "  <cpu mode='host-passthrough' check='none' migratable='off'/>"
			: x86
				? "  <cpu mode='custom' match='exact'>\n    <model fallback='allow'>qemu64</model>\n  </cpu>"
				: "  <cpu mode='custom' match='exact'>\n    <model>max</model>\n  </cpu>";

	const clock = windows
		? "  <clock offset='localtime'>\n    <timer name='hypervclock' present='yes'/>\n  </clock>"
		: "  <clock offset='utc'/>";

	const tpm = spec.tpm
		? `    <tpm model='${x86 ? "tpm-crb" : "tpm-tis"}'>
      <backend type='emulator' version='2.0'/>
    </tpm>
`
		: "";

	const clipboard = spec.clipboard
		? `    <channel type='qemu-vdagent'>
      <source>
        <clipboard copypaste='yes'/>
      </source>
      <target type='virtio' name='com.redhat.spice.0'/>
    </channel>
`
		: "";

	const scsi =
		spec.arch === "aarch64" && spec.cdroms.length > 0
			? "    <controller type='scsi' model='virtio-scsi'/>\n"
			: "";

	const lines = [
		`<domain type='${spec.accel === "kvm" ? "kvm" : "qemu"}'>`,
		`  <name>${e(spec.name)}</name>`,
		`  <uuid>${e(spec.uuid)}</uuid>`,
		...(spec.title !== null ? [`  <title>${e(spec.title)}</title>`] : []),
		`  <metadata>
    <neo:machine xmlns:neo='${NEO_XMLNS}'>
      <neo:preset>${e(spec.preset)}</neo:preset>
      <neo:created>${spec.createdAt}</neo:created>
    </neo:machine>
  </metadata>`,
		`  <memory unit='MiB'>${spec.maxMemoryMiB}</memory>`,
		`  <currentMemory unit='MiB'>${spec.memoryMiB}</currentMemory>`,
		`  <vcpu placement='static'>${spec.vcpus}</vcpu>`,
		`  <os>
    <type arch='${spec.arch}' machine='${x86 ? "q35" : "virt"}'>hvm</type>
${os}  </os>`,
		`  <features>\n${features}\n  </features>`,
		cpu,
		clock,
		`  <devices>
${[...diskXml(spec, boots), ...cdromXml(spec, boots)].join("\n")}
${scsi}${nicXml(spec, boots).join("\n")}
${tpm}    <channel type='unix'>
      <target type='virtio' name='org.qemu.guest_agent.0'/>
    </channel>
${clipboard}    <graphics type='vnc' keymap='${spec.keymap}'>
      <listen type='socket'/>
    </graphics>
    <video>
      <model type='${spec.video}'/>
    </video>
    <memballoon model='virtio' freePageReporting='on'>
      <stats period='2'/>
    </memballoon>
    <rng model='virtio'>
      <backend model='random'>/dev/urandom</backend>
    </rng>
    <controller type='usb' model='qemu-xhci'/>
    <input type='tablet' bus='usb'/>
  </devices>`,
		"</domain>",
	];
	return `${lines.join("\n")}\n`;
}

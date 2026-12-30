import {
	type BootDevice,
	type Firmware,
	type ImageRef,
	IsoName,
	isNasPool,
	isVmDiskPool,
	Keymap,
	type MachineState,
	NeoError,
	type NetworkSource,
	type OffReason,
	type PausedReason,
	type PoolName,
	Preset,
	VM_POOL_DIR,
	type VmPoolName,
	vmFileAt,
	vmPoolDir,
} from "@neo/shared";
import { XMLParser } from "fast-xml-parser";

/** Namespace of the metadata neo writes into every domain it defines (`<neo:machine>`). */
export const NEO_XMLNS = "https://neo.lab/xmlns/machine/1";

/** L15: where the directory pools point. */
export const POOL_DIRS: Record<"neo-vms" | "neo-iso", string> = {
	"neo-vms": VM_POOL_DIR,
	"neo-iso": "/var/lib/libvirt/images/neo-iso",
};

/** The folder of a pool whose folder is fixed: every one but those of the NAS. */
export const poolDir = (pool: VmPoolName | "neo-iso"): string =>
	pool === "neo-iso" ? POOL_DIRS[pool] : vmPoolDir(pool);

export interface ParsedDisk {
	target: string;
	bus: string;
	format: string;
	readonly: boolean;
	pool: PoolName | null;
	volume: string | null;
	path: string;
	bootOrder: number | null;
	/** The files behind this one (`<backingStore>`), outermost first. Libvirt shows them for a running machine. */
	backing: string[];
	/** The disk is `<shareable/>`: another machine may write to it too. */
	shareable: boolean;
}

export interface ParsedCdrom {
	target: string;
	bus: string;
	image: ImageRef | null;
	path: string | null;
	bootOrder: number | null;
	/** The source is a pool volume (`type='volume'`): libvirt cannot revert an external snapshot while one is inserted. */
	volumeSource: boolean;
}

export interface ParsedNic {
	mac: string;
	model: string;
	source: NetworkSource;
	hostDevice: string | null;
	bootOrder: number | null;
}

/**
 * What a definition says about memory the guest frees (`freePageReporting` of the memory balloon). `unset`: nothing, so QEMU keeps it.
 * `none`: there is no virtio balloon. `fixed`: the memory cannot go back whatever the balloon says, because it is locked, made of huge
 * pages or shared with a device of the host.
 */
export type FreedMemoryState = "on" | "off" | "unset" | "none" | "fixed";

export interface ParsedDomain {
	uuid: string;
	name: string;
	title: string | null;
	description: string | null;
	/** `kvm` or `qemu` (TCG). */
	type: string;
	arch: "x86_64" | "aarch64" | "other";
	machineType: string;
	cpuModel: string;
	vcpus: number;
	memoryKiB: number;
	currentMemoryKiB: number;
	firmware: Firmware;
	nvramFormat: "qcow2" | "raw" | null;
	nvramPath: string | null;
	tpm: boolean;
	/** The `<backend type>` of the TPM (`emulator` is swtpm, `passthrough` a device of the host); null without a TPM. */
	tpmBackend: string | null;
	/** The clipboard channel (`qemu-vdagent`): QEMU cannot save the running state of a machine that has one. */
	vdagent: boolean;
	disks: ParsedDisk[];
	cdroms: ParsedCdrom[];
	/** Folders of the host the machine sees (`<filesystem type='mount'>`, virtiofs or 9p): the host path and the guest's name. */
	filesystems: { source: string; target: string; readonly: boolean }[];
	nics: ParsedNic[];
	freedMemory: FreedMemoryState;
	/** The `keymap` of the VNC `<graphics>` when neo knows it; null when it is absent or not one of the `Keymap` list. */
	keymap: Keymap | null;
	/** The raw `keymap` attribute: null when there is none (QEMU then uses en-us), set when `keymap` is null means "unrecognised". */
	keymapAttr: string | null;
	video: string;
	bootOrder: BootDevice[];
	/** The libosinfo id of the guest OS, for example `http://debian.org/debian/12`. */
	osInfoId: string | null;
	neo: {
		preset: Preset;
		createdAt: number;
		resetNvram: boolean;
	} | null;
}

type Node = Record<string, unknown>;

const parser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	parseAttributeValue: false,
	parseTagValue: false,
	trimValues: true,
	// Elements that may repeat are always arrays.
	isArray: (name) => ["disk", "interface", "controller"].includes(name),
});

const asNode = (value: unknown): Node =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Node)
		: {};
const asArray = (value: unknown): Node[] =>
	Array.isArray(value) ? value.map(asNode) : value ? [asNode(value)] : [];
const text = (value: unknown): string => {
	if (typeof value === "string") return value;
	if (typeof value === "number") return String(value);
	const inner = asNode(value)["#text"];
	return typeof inner === "string" ? inner : "";
};
const attr = (node: unknown, name: string): string | null => {
	const value = asNode(node)[`@_${name}`];
	return typeof value === "string" ? value : null;
};
const has = (node: Node, name: string): boolean => name in node;

const KIB_PER_UNIT: Record<string, number> = {
	b: 1 / 1024,
	bytes: 1 / 1024,
	kb: 1000 / 1024,
	k: 1,
	kib: 1,
	mb: 1_000_000 / 1024,
	m: 1024,
	mib: 1024,
	gb: 1_000_000_000 / 1024,
	g: 1024 ** 2,
	gib: 1024 ** 2,
	tb: 1_000_000_000_000 / 1024,
	t: 1024 ** 3,
	tib: 1024 ** 3,
};

function kibOf(node: unknown): number {
	const value = Number(text(node));
	if (!Number.isFinite(value)) return 0;
	const unit = (attr(node, "unit") ?? "KiB").toLowerCase();
	return Math.round(value * (KIB_PER_UNIT[unit] ?? 1));
}

/** The pool a path lies in and which file of it; null for a file in none (also one of a NAS pool, whose folder is not fixed). */
export function poolOf(
	path: string,
): { pool: PoolName; volume: string } | null {
	const iso = `${POOL_DIRS["neo-iso"]}/`;
	if (!path.startsWith(iso)) return vmFileAt(path);
	const volume = path.slice(iso.length);
	return volume && !volume.includes("/") ? { pool: "neo-iso", volume } : null;
}

interface Source {
	pool: PoolName | null;
	volume: string | null;
	path: string | null;
}

function parseSource(disk: Node): Source {
	const source = asNode(disk.source);
	const type = attr(disk, "type");
	const poolName = attr(source, "pool");
	const volume = attr(source, "volume");
	if (type === "volume" && poolName && volume) {
		const fixed = poolName === "neo-iso" || isVmDiskPool(poolName);
		const dir = fixed ? poolDir(poolName) : null;
		return {
			pool: fixed || isNasPool(poolName) ? poolName : null,
			volume,
			path: dir ? `${dir}/${volume}` : null,
		};
	}
	const path = attr(source, "file") ?? attr(source, "dev");
	if (path) {
		const hit = poolOf(path);
		return { pool: hit?.pool ?? null, volume: hit?.volume ?? null, path };
	}
	return { pool: null, volume: null, path: null };
}

/** The nested `<backingStore>` elements of a disk, as paths, outermost first (an empty `<backingStore/>` ends the chain). */
function backingChain(disk: Node): string[] {
	const out: string[] = [];
	let node = asNode(disk.backingStore);
	while (Object.keys(node).length > 0 && out.length < 32) {
		const path = parseSource(node).path;
		if (path) out.push(path);
		node = asNode(node.backingStore);
	}
	return out;
}

const order = (node: unknown): number | null => {
	const value = attr(asNode(node).boot, "order");
	const n = value === null ? Number.NaN : Number(value);
	return Number.isInteger(n) ? n : null;
};

function parseNetworkSource(nic: Node): NetworkSource {
	const type = attr(nic, "type") ?? "";
	const source = asNode(nic.source);
	if (type === "bridge") {
		const bridge = attr(source, "bridge");
		if (bridge) return { kind: "bridge", bridge };
	}
	if (type === "network") {
		const network = attr(source, "network");
		if (network === "default") return { kind: "nat" };
		return { kind: "other", description: `libvirt network ${network ?? "?"}` };
	}
	return { kind: "other", description: `${type || "unknown"} interface` };
}

/** The kinds of adapter that hand the guest a device of the host. */
const HOST_ADAPTERS = ["hostdev", "vdpa"];

function freedMemoryOf(root: Node, devices: Node): FreedMemoryState {
	const backing = asNode(root.memoryBacking);
	if (
		has(backing, "locked") ||
		has(backing, "hugepages") ||
		has(devices, "hostdev") ||
		asArray(devices.interface).some((nic) =>
			HOST_ADAPTERS.includes(attr(nic, "type") ?? ""),
		)
	)
		return "fixed";
	const balloon = devices.memballoon;
	if (!attr(balloon, "model")?.startsWith("virtio")) return "none";
	const said = attr(balloon, "freePageReporting");
	return said === null ? "unset" : said === "on" ? "on" : "off";
}

function firmwareOf(os: Node): {
	firmware: Firmware;
	nvramFormat: "qcow2" | "raw" | null;
	nvramPath: string | null;
} {
	const loader = asNode(os.loader);
	const nvram = asNode(os.nvram);
	const efi = attr(os, "firmware") === "efi";
	const hasLoader = text(os.loader) !== "" || has(os, "loader");
	const nvramFormatAttr = attr(nvram, "format");
	const nvramFormat =
		nvramFormatAttr === "qcow2" ? "qcow2" : has(os, "nvram") ? "raw" : null;
	const nvramPath = text(os.nvram) || null;
	if (!efi && !hasLoader)
		return { firmware: "bios", nvramFormat: null, nvramPath: null };
	const secure = attr(loader, "secure") === "yes";
	return {
		firmware: secure ? "uefi-secure" : "uefi",
		nvramFormat,
		nvramPath,
	};
}

/** Parses `virsh dumpxml` output. Throws INTERNAL for XML that is not a domain. */
export function parseDomainXml(xml: string): ParsedDomain {
	let root: Node;
	try {
		root = asNode(asNode(parser.parse(xml)).domain);
	} catch {
		throw new NeoError("INTERNAL", "libvirt returned XML that cannot be read");
	}
	const uuid = text(root.uuid);
	const name = text(root.name);
	if (!uuid || !name)
		throw new NeoError("INTERNAL", "libvirt returned a domain without a name");

	const os = asNode(root.os);
	const osType = asNode(os.type);
	const archAttr = attr(osType, "arch");
	const arch =
		archAttr === "x86_64" || archAttr === "aarch64" ? archAttr : "other";
	const devices = asNode(root.devices);
	const metadata = asNode(root.metadata);
	const machineMeta = asNode(metadata["neo:machine"]);
	const preset = Preset.safeParse(text(machineMeta["neo:preset"]));
	const created = Number(text(machineMeta["neo:created"]));
	const cpu = asNode(root.cpu);
	const cpuModel = text(cpu.model) || attr(cpu, "mode") || "";
	const osInfo = asNode(
		asNode(metadata["libosinfo:libosinfo"])["libosinfo:os"],
	);

	const disks: ParsedDisk[] = [];
	const cdroms: ParsedCdrom[] = [];
	for (const disk of asArray(devices.disk)) {
		const device = attr(disk, "device") ?? "disk";
		const target = attr(asNode(disk.target), "dev") ?? "";
		const bus = attr(asNode(disk.target), "bus") ?? "";
		const source = parseSource(disk);
		const bootOrder = order(disk);
		if (device === "cdrom") {
			const image =
				source.volume &&
				(source.pool === "neo-iso" ||
					(source.pool && isNasPool(source.pool))) &&
				IsoName.safeParse(source.volume).success
					? { pool: source.pool, volume: source.volume }
					: null;
			cdroms.push({
				target,
				bus,
				image,
				path: source.path,
				bootOrder,
				volumeSource:
					attr(disk, "type") === "volume" &&
					Boolean(attr(asNode(disk.source), "volume")),
			});
		} else if (device === "disk") {
			disks.push({
				target,
				bus,
				format: attr(asNode(disk.driver), "type") ?? "raw",
				readonly: has(disk, "readonly"),
				pool: source.pool,
				volume: source.volume,
				path: source.path ?? "",
				bootOrder,
				backing: backingChain(disk),
				shareable: has(disk, "shareable"),
			});
		}
	}

	const nics: ParsedNic[] = asArray(devices.interface).map((nic) => ({
		mac: (attr(asNode(nic.mac), "address") ?? "").toLowerCase(),
		model: attr(asNode(nic.model), "type") ?? "",
		source: parseNetworkSource(nic),
		hostDevice: attr(asNode(nic.target), "dev"),
		bootOrder: order(nic),
	}));

	const graphics = asArray(devices.graphics).find(
		(g) => attr(g, "type") === "vnc",
	);
	const keymap = Keymap.safeParse(attr(graphics, "keymap") ?? "");

	// Boot order: the per-device `<boot order>`; foreign VMs may use `<os><boot dev>` instead.
	const ordered: { order: number; device: BootDevice }[] = [];
	for (const d of disks)
		if (d.bootOrder !== null)
			ordered.push({ order: d.bootOrder, device: "disk" });
	for (const c of cdroms)
		if (c.bootOrder !== null)
			ordered.push({ order: c.bootOrder, device: "cdrom" });
	for (const n of nics)
		if (n.bootOrder !== null)
			ordered.push({ order: n.bootOrder, device: "network" });
	ordered.sort((a, b) => a.order - b.order);
	let bootOrder = ordered
		.map((entry) => entry.device)
		.filter((device, i, list) => list.indexOf(device) === i);
	if (bootOrder.length === 0) {
		const legacy = Array.isArray(os.boot) ? os.boot : os.boot ? [os.boot] : [];
		const map: Record<string, BootDevice> = {
			hd: "disk",
			cdrom: "cdrom",
			network: "network",
		};
		bootOrder = legacy
			.map((b) => map[attr(b, "dev") ?? ""])
			.filter((d): d is BootDevice => d !== undefined)
			.filter((device, i, list) => list.indexOf(device) === i);
	}

	const fw = firmwareOf(os);
	return {
		uuid,
		name,
		title: text(root.title) || null,
		description: text(root.description) || null,
		type: attr(root, "type") ?? "",
		arch,
		machineType: attr(osType, "machine") ?? "",
		cpuModel,
		vcpus: Number(text(root.vcpu)) || 0,
		memoryKiB: kibOf(root.memory),
		currentMemoryKiB: kibOf(root.currentMemory) || kibOf(root.memory),
		firmware: fw.firmware,
		nvramFormat: fw.nvramFormat,
		nvramPath: fw.nvramPath,
		tpm: has(devices, "tpm"),
		tpmBackend: has(devices, "tpm")
			? attr(asNode(asNode(devices.tpm).backend), "type")
			: null,
		vdagent: asArray(devices.channel).some(
			(c) => attr(c, "type") === "qemu-vdagent",
		),
		disks,
		cdroms,
		filesystems: asArray(devices.filesystem).flatMap((fs) => {
			const dir = attr(asNode(fs.source), "dir");
			return dir
				? [
						{
							source: dir,
							target: attr(asNode(fs.target), "dir") ?? "",
							readonly: has(fs, "readonly"),
						},
					]
				: [];
		}),
		nics,
		freedMemory: freedMemoryOf(root, devices),
		keymap: keymap.success ? keymap.data : null,
		keymapAttr: attr(graphics, "keymap") ?? null,
		video: attr(asNode(asNode(devices.video).model), "type") ?? "",
		bootOrder,
		osInfoId: attr(osInfo, "id"),
		neo:
			preset.success && Number.isFinite(created)
				? {
						preset: preset.data,
						createdAt: created,
						resetNvram: text(machineMeta["neo:resetNvram"]) === "1",
					}
				: null,
	};
}

/** `virsh domstate --reason`: `running (booted)`, `paused (ioerror)`, `shut off (unknown)`, ... */
export function parseDomstate(output: string): {
	state: MachineState;
	pausedReason: PausedReason | null;
	offReason?: OffReason;
} {
	const line = output.trim().split("\n")[0]?.trim() ?? "";
	const match = /^([a-z ]+?)(?:\s*\(([^)]*)\))?$/.exec(line);
	const word = match?.[1] ?? "";
	const reason = match?.[2] ?? "";
	switch (word) {
		case "running":
		case "blocked":
		case "idle":
			return { state: "running", pausedReason: null };
		case "paused":
			return {
				state: "paused",
				pausedReason:
					reason === "user"
						? "user"
						: reason === "ioerror"
							? "ioerror"
							: "other",
			};
		case "in shutdown":
		case "dying":
			return { state: "stopping", pausedReason: null };
		case "crashed":
			return { state: "crashed", pausedReason: null };
		case "pmsuspended":
			return { state: "suspended", pausedReason: null };
		default:
			return {
				state: "stopped",
				pausedReason: null,
				...(reason === "failed" || reason === "crashed"
					? { offReason: reason }
					: {}),
			};
	}
}

import { constants, type Stats } from "node:fs";
import { access, lstat, open, readdir } from "node:fs/promises";
import {
	DRIVE_MOUNTPOINTS_MAX,
	DRIVE_PARTITIONS_MAX,
	DRIVES_MAX,
	DRIVES_NAS_ROOT,
	type Drive,
	type DriveBus,
	type DriveList,
	type DrivePartition,
	type DriveUse,
	isControlChar,
	NeoError,
	ReencryptProgress,
} from "@neo/shared";
import { z } from "zod";
import { type MountInfoEntry, parseMountinfo } from "../mountinfo.js";
import { PB_REENCRYPT_FILE, PB_STATE } from "../preboot/paths.js";
import { readDataDiskUuids } from "./data-disk-units.js";
import { type DriveFacts, eligibility } from "./drive-eligibility.js";
import { type RunChild, runChild } from "./limits.js";
import { readMachineDisks } from "./machine-disks.js";
import type { Handlers, OpsModule } from "./ops.js";
import { readRootFile } from "./preboot.js";
import {
	type MoveRecordRead,
	moveFacts,
	readMoveRecord,
} from "./system-move.js";

/**
 * `disk.drives` (Disk > Drives, read only): the physical drives of the host with their partitions, what uses each of them and
 * whether it may be changed. It takes no arguments and changes nothing. What it runs and reads is fixed here: `lsblk` and (when
 * installed) `pvs` with a fixed argv, and the files `/proc/swaps`, `/proc/self/mountinfo` (the helper's own mount table, which is
 * the host's), `/proc/mdstat` and, per drive and partition, `/sys/block/<name>/holders`. Every answer is parsed with zod, bounded
 * in size and in count, and every text a drive reports about itself (model, label, serial) loses its control characters. The answer
 * drives later destructive decisions (D2), so the rule fails closed: a drive the helper cannot place is locked, never free.
 */

export const DRIVES_FIXED = {
	lsblk: "/usr/bin/lsblk",
	pvs: "/usr/sbin/pvs",
	swaps: "/proc/swaps",
	mountinfo: "/proc/self/mountinfo",
	mdstat: "/proc/mdstat",
	sysBlock: "/sys/block",
	sysClassBlock: "/sys/class/block",
} as const;

/** The columns of lsblk, fixed: the parser below reads exactly these. */
export const LSBLK_COLUMNS =
	"NAME,KNAME,PATH,MAJ:MIN,TYPE,SIZE,RM,RO,HOTPLUG,TRAN,MODEL,VENDOR,SERIAL,WWN,PTTYPE,PTUUID,FSTYPE,LABEL,UUID,PARTN,START,MOUNTPOINTS,FSUSED";
const LSBLK_ARGS = [
	"--json",
	"--bytes",
	"--all",
	"--output",
	LSBLK_COLUMNS,
] as const;
const PVS_ARGS = [
	"--reportformat",
	"json",
	"--units",
	"b",
	"--nosuffix",
	"--output",
	"pv_name,vg_name",
] as const;

export const DRIVES_LIMITS = {
	lsblkTimeoutMs: 10_000,
	pvsTimeoutMs: 5_000,
	lsblkMaxOutputBytes: 4 * 1024 * 1024,
	pvsMaxOutputBytes: 256 * 1024,
	/** Bytes read of /proc/swaps, mountinfo and mdstat (a longer file is refused, not cut: half a mount table could hide a mount). */
	fileMaxBytes: 4 * 1024 * 1024,
	/** Nodes of the whole lsblk tree (drives, partitions, volumes). */
	maxNodes: 4096,
	/** Deepest nesting followed (a disk, a partition, a LUKS, an LVM, an md: five is already unusual). */
	maxDepth: 12,
	/** Entries of a /sys/block folder listing that are looked at. */
	maxSysEntries: 512,
	textChars: 128,
} as const;

/** Mount points that make a drive the system's. */
const SYSTEM_MOUNTS: readonly string[] = [
	"/",
	"/boot",
	"/boot/efi",
	"/usr",
	"/var",
	"/etc",
];
/** neo's own data: the data folder and the encrypted state volume. */
const STATE_DIRS: readonly string[] = ["/var/lib/neo", "/srv/neo-state"];
/** Where the disks of the machines live. */
const POOL_DIR = "/var/lib/libvirt/images/neo-vms";

const SECTOR = 512;
const SWAP_MARK = "[SWAP]";
/** File systems and signatures of volumes that other devices are built on. */
const LVM_FS = new Set(["LVM2_member"]);
const RAID_FS = new Set([
	"linux_raid_member",
	"ddf_raid_member",
	"isw_raid_member",
]);
/** Signatures of a member of something that spans devices without the kernel showing a holder. */
export const POOL_FS: ReadonlySet<string> = new Set([
	"zfs_member",
	"bcache",
	"ceph_bluestore",
	"drbd",
	"bcachefs",
	"stratis",
]);
/** Kernel names of devices that are no drive: RAM disks, loop devices, network block devices, floppies, optical drives. */
const NOT_A_DRIVE = /^(zram|ram|loop|nbd|fd|sr|md|dm-)\d*/;
const DEVICE_PATH = /^\/dev\/[A-Za-z0-9._-]{1,64}$/;
const KNAME = /^[A-Za-z0-9._-]{1,64}$/;

// ---- what lsblk answers --------------------------------------------------------------------------------------------------

const Flag = z
	.union([z.boolean(), z.number(), z.string()])
	.nullish()
	.transform((v) => v === true || v === 1 || v === "1" || v === "true");

/** A number lsblk may print as a number or as a string (older versions print sizes as strings). */
const Count = z
	.union([z.number(), z.string()])
	.nullish()
	.transform((v, ctx): number | null => {
		if (v === null || v === undefined || v === "") return null;
		const n = typeof v === "number" ? v : Number(v);
		if (!Number.isSafeInteger(n) || n < 0) {
			ctx.addIssue({ code: "custom", message: "not a whole number" });
			return z.NEVER;
		}
		return n;
	});

const Str = z.string().nullish();

interface RawNode {
	name?: string | null | undefined;
	kname?: string | null | undefined;
	path?: string | null | undefined;
	"maj:min"?: string | null | undefined;
	type?: string | null | undefined;
	size: number | null;
	rm: boolean;
	ro: boolean;
	hotplug: boolean;
	tran?: string | null | undefined;
	model?: string | null | undefined;
	vendor?: string | null | undefined;
	serial?: string | null | undefined;
	wwn?: string | null | undefined;
	pttype?: string | null | undefined;
	ptuuid?: string | null | undefined;
	fstype?: string | null | undefined;
	label?: string | null | undefined;
	uuid?: string | null | undefined;
	partn: number | null;
	start: number | null;
	mountpoints?: (string | null)[] | null | undefined;
	fsused: number | null;
	children?: RawNode[] | undefined;
}

const RawNodeSchema: z.ZodType<RawNode, unknown> = z.lazy(() =>
	z.looseObject({
		name: Str,
		kname: Str,
		path: Str,
		"maj:min": Str,
		type: Str,
		size: Count,
		rm: Flag,
		ro: Flag,
		hotplug: Flag,
		tran: Str,
		model: Str,
		vendor: Str,
		serial: Str,
		wwn: Str,
		pttype: Str,
		ptuuid: Str,
		fstype: Str,
		label: Str,
		uuid: Str,
		partn: Count,
		start: Count,
		mountpoints: z.array(z.string().nullable()).nullish(),
		fsused: Count,
		children: z.array(RawNodeSchema).optional(),
	}),
);

const LsblkOut = z.strictObject({ blockdevices: z.array(RawNodeSchema) });

/** The lsblk tree of an answer; a text that is not exactly that shape is refused. */
export function parseLsblk(text: string): RawNode[] {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new NeoError("UNAVAILABLE", "lsblk gave no readable answer");
	}
	const parsed = LsblkOut.safeParse(json);
	if (!parsed.success)
		throw new NeoError("UNAVAILABLE", "lsblk gave no readable answer");
	let count = 0;
	const walk = (nodes: RawNode[], depth: number) => {
		if (depth > DRIVES_LIMITS.maxDepth)
			throw new NeoError("UNAVAILABLE", "lsblk gave no readable answer");
		for (const node of nodes) {
			count += 1;
			if (count > DRIVES_LIMITS.maxNodes)
				throw new NeoError("UNAVAILABLE", "lsblk listed too many devices");
			walk(node.children ?? [], depth + 1);
		}
	};
	walk(parsed.data.blockdevices, 0);
	return parsed.data.blockdevices;
}

// ---- the other facts -------------------------------------------------------------------------------------------------------

const unescapeOctal = (v: string): string =>
	v.replace(/\\([0-7]{3})/g, (_m, oct: string) =>
		String.fromCharCode(Number.parseInt(oct, 8)),
	);

/** The devices of `/proc/swaps` (its first column; the header line and files have no device and are skipped by the type). */
export function parseSwaps(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split("\n").slice(1)) {
		const parts = line.split(/\s+/);
		if (parts[0] && parts[0] !== "" && parts[1] === "partition")
			out.push(unescapeOctal(parts[0]));
	}
	return out;
}

/** The kernel names of the members of every software RAID of `/proc/mdstat` (`sdb1` of `md0 : active raid1 sdb1[1] sda1[0]`). */
export function parseMdstat(text: string): Set<string> {
	const members = new Set<string>();
	for (const line of text.split("\n")) {
		if (!/^md[A-Za-z0-9_]* : /.test(line)) continue;
		for (const token of line.split(/\s+/).slice(2)) {
			const m = /^([A-Za-z0-9._-]+)\[\d+\](?:\([A-Z]\))?$/.exec(token);
			if (m?.[1]) members.add(m[1]);
		}
	}
	return members;
}

const PvsOut = z.looseObject({
	report: z.array(
		z.looseObject({
			pv: z
				.array(z.looseObject({ pv_name: z.string(), vg_name: z.string() }))
				.optional(),
		}),
	),
});

/** The paths of the LVM physical volumes `pvs` lists (an answer that is not that shape lists none). */
export function parsePvs(text: string): Set<string> {
	try {
		const parsed = PvsOut.safeParse(JSON.parse(text));
		if (!parsed.success) return new Set();
		return new Set(
			parsed.data.report.flatMap((r) => (r.pv ?? []).map((pv) => pv.pv_name)),
		);
	} catch {
		return new Set();
	}
}

// ---- building the answer -------------------------------------------------------------------------------------------------

/** What the helper read, before it is put together. */
export interface RawHost {
	lsblk: RawNode[];
	/** The devices of /proc/swaps. */
	swaps: string[];
	mounts: MountInfoEntry[];
	/** Kernel names of the members of software RAIDs. */
	mdMembers: ReadonlySet<string>;
	/** Paths of LVM physical volumes (empty when `pvs` is not there or says nothing). */
	pvs: ReadonlySet<string>;
	/** The names under `/sys/block/<kname>/holders` of every drive and partition. */
	holders: Readonly<Record<string, readonly string[]>>;
	now: number;
	/**
	 * Test aid (D2): a loop device is a drive, and counts as removable and as free of the system, because the root-owned file
	 * `/etc/neo/drives-allow-loop` exists. Absent on a real install; see `loopAllowed`.
	 */
	allowLoop?: boolean;
	/** The file system ids the data disks of this host are mounted by (their mount units); absent: none. */
	dataUuids?: ReadonlySet<string>;
	/** Devices a virtual machine or a storage pool of libvirt names; null: that cannot be told; absent: not looked. */
	machineDisks?: readonly string[] | null;
	/** The record of a system move (`/etc/neo/system-move.json`); absent: none was looked for. */
	move?: MoveRecordRead;
	/** The progress of an in-place encryption of the system disk (`/run/neo-preboot/reencrypt.json`); null or absent: none. */
	reencrypt?: ReencryptProgress | null;
}

/** A loop device (`loop0`, never one of its partitions). */
const isLoop = (n: RawNode): boolean =>
	n.type === "loop" && /^loop\d+$/.test(n.kname ?? n.name ?? "");

/** A top-level device that is a drive: a disk that is no RAM, loop, network or device-mapper device; a loop device only on request. */
const isDriveNode = (n: RawNode, allowLoop: boolean): boolean => {
	const name = n.kname ?? n.name ?? "";
	if (allowLoop && isLoop(n)) return KNAME.test(name);
	return n.type === "disk" && !NOT_A_DRIVE.test(name) && KNAME.test(name);
};

/** Text a device reports about itself: no control or bidi characters, one line, bounded; empty is null. */
export function cleanText(
	value: string | null | undefined,
	max: number = DRIVES_LIMITS.textChars,
): string | null {
	if (value === null || value === undefined) return null;
	const text = Array.from(value, (c) =>
		isControlChar(c.codePointAt(0) ?? 0) ? " " : c,
	)
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	if (text === "") return null;
	let cut = text.slice(0, max);
	const last = cut.charCodeAt(cut.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
	return cut;
}

const kname = (n: RawNode): string => n.kname ?? n.name ?? "";
const pathOf = (n: RawNode): string => n.path ?? `/dev/${kname(n)}`;

function* subtree(node: RawNode): Generator<RawNode> {
	yield node;
	for (const child of node.children ?? []) yield* subtree(child);
}

const under = (path: string, root: string): boolean =>
	path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** A mount at `mp` holds `dir` when it is `dir`, above it (not `/`) or inside it. */
const holdsDir = (mp: string, dir: string): boolean =>
	(mp !== "/" && under(dir, mp)) || under(mp, dir);

/** The mount entries that belong to a device: the same `major:minor`, or the same source path (btrfs reports an anonymous number). */
function mountsOf(
	node: RawNode,
	mounts: readonly MountInfoEntry[],
): MountInfoEntry[] {
	const majmin = node["maj:min"] ?? null;
	const paths = new Set([pathOf(node), `/dev/${kname(node)}`]);
	if (node.name) paths.add(`/dev/mapper/${node.name}`);
	return mounts.filter(
		(m) =>
			(majmin !== null && m.dev === majmin) ||
			paths.has(m.source) ||
			(node.uuid
				? m.source === `/dev/disk/by-uuid/${node.uuid}` ||
					m.source === `UUID=${node.uuid}`
				: false),
	);
}

/** The devices of a btrfs file system that is on more than one of them: they carry the same id. */
function sharedBtrfs(nodes: readonly RawNode[]): Set<string> {
	const byUuid = new Map<string, Set<string>>();
	for (const root of nodes)
		for (const node of subtree(root)) {
			if (node.fstype !== "btrfs" || !node.uuid) continue;
			const paths = byUuid.get(node.uuid) ?? new Set<string>();
			byUuid.set(node.uuid, paths.add(pathOf(node)));
		}
	return new Set(
		[...byUuid.values()].flatMap((p) => (p.size > 1 ? [...p] : [])),
	);
}

interface Placed {
	uses: Set<DriveUse>;
	mountpoints: Set<string>;
	/** Holders (names under /sys/.../holders) no lsblk node explains. */
	held: boolean;
}

/** Everything the host does with the devices of one subtree (a partition with what is built on it, or a whole drive). */
function place(
	root: RawNode,
	host: RawHost,
	byKname: Map<string, RawNode>,
): Placed {
	const uses = new Set<DriveUse>();
	const mountpoints = new Set<string>();
	let held = false;
	for (const node of subtree(root)) {
		const name = kname(node);
		const type = node.type ?? "";
		const fs = node.fstype ?? "";
		const path = pathOf(node);
		for (const mp of node.mountpoints ?? []) {
			if (mp === null) continue;
			if (mp === SWAP_MARK) uses.add("swap");
			else mountpoints.add(mp);
		}
		for (const m of mountsOf(node, host.mounts)) mountpoints.add(m.mountPoint);
		if (
			host.swaps.some(
				(s) =>
					s === path ||
					s === `/dev/${name}` ||
					(node.name ? s === `/dev/mapper/${node.name}` : false),
			)
		)
			uses.add("swap");
		if (LVM_FS.has(fs) || type === "lvm" || host.pvs.has(path)) uses.add("lvm");
		if (
			RAID_FS.has(fs) ||
			type.startsWith("raid") ||
			type === "md" ||
			host.mdMembers.has(name)
		)
			uses.add("raid");
		if (type === "crypt") uses.add("luks");
		if (POOL_FS.has(fs)) uses.add("pool");
		for (const holder of host.holders[name] ?? []) {
			const other = byKname.get(holder);
			const otherType = other?.type ?? "";
			if (other === undefined) held = true;
			else if (otherType === "lvm") uses.add("lvm");
			else if (otherType === "crypt") uses.add("luks");
			else if (otherType.startsWith("raid") || otherType === "md")
				uses.add("raid");
			else if (otherType !== "part") held = true;
		}
	}
	// Mount points: what they mean.
	for (const mp of mountpoints) {
		uses.add("mounted");
		if (SYSTEM_MOUNTS.includes(mp)) uses.add("system");
		if (STATE_DIRS.some((dir) => holdsDir(mp, dir))) uses.add("neo-state");
		if (holdsDir(mp, POOL_DIR)) uses.add("vm-pool");
		if (under(mp, DRIVES_NAS_ROOT)) uses.add("nas");
	}
	return { uses, mountpoints, held };
}

const ORDER: DriveUse[] = [
	"system",
	"encrypting",
	"old-system",
	"move-target",
	"neo-state",
	"data-disk",
	"machine-disk",
	"vm-pool",
	"nas",
	"mounted",
	"swap",
	"lvm",
	"raid",
	"pool",
	"luks",
];
const ordered = (uses: Iterable<DriveUse>): DriveUse[] => {
	const set = new Set(uses);
	return ORDER.filter((u) => set.has(u));
};

function busOf(node: RawNode): DriveBus {
	const name = kname(node);
	const tran = (node.tran ?? "").toLowerCase();
	if (tran === "usb") return "usb";
	if (tran === "nvme" || name.startsWith("nvme")) return "nvme";
	if (tran === "sata") return "sata";
	if (name.startsWith("mmcblk")) return "mmc";
	if (/^vd[a-z]+$/.test(name) || tran === "virtio") return "virtio";
	return "other";
}

const idPart = (value: string): string =>
	value
		.replace(/[^A-Za-z0-9._:-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 80);

/**
 * A name that stays when the drive is plugged into another port: the WWN, else the model with the serial number and the size,
 * else (a drive that tells neither) the model, size and kernel name, which only holds until the next boot.
 */
function idOf(
	node: RawNode,
	model: string | null,
	serial: string | null,
	size: number,
): string {
	const wwn = cleanText(node.wwn);
	if (wwn) return `wwn-${idPart(wwn)}`;
	const label =
		idPart(`${cleanText(node.vendor) ?? ""} ${model ?? ""}`) || "drive";
	if (serial) return `${label}-${idPart(serial)}-${size}`;
	return `${label}-${size}-${idPart(kname(node)) || "x"}`;
}

function toPartition(
	node: RawNode,
	host: RawHost,
	byKname: Map<string, RawNode>,
	whole: boolean,
): DrivePartition {
	const placed = place(node, host, byKname);
	const mountpoints = [...placed.mountpoints].sort(
		(a, b) => a.length - b.length || (a < b ? -1 : 1),
	);
	// The space used is the file system's own, or (for a physical volume or a container) what the mounted volumes on it use.
	let used: number | null = null;
	for (const n of subtree(node)) {
		const mountedHere = (n.mountpoints ?? []).some(
			(mp) => mp !== null && mp !== SWAP_MARK,
		);
		if (mountedHere && n.fsused !== null) used = (used ?? 0) + n.fsused;
	}
	const number = whole
		? 0
		: (node.partn ?? Number(/(\d+)$/.exec(kname(node))?.[1] ?? 0));
	return {
		path: pathOf(node),
		number: Math.min(65_535, number),
		start: whole ? 0 : (node.start ?? 0) * SECTOR,
		sizeBytes: node.size ?? 0,
		fsType: cleanText(node.fstype),
		label: cleanText(node.label),
		uuid: cleanText(node.uuid),
		mountpoints: mountpoints
			.map((mp) => cleanText(mp, 512) ?? "")
			.filter((mp) => mp !== "")
			.slice(0, DRIVE_MOUNTPOINTS_MAX),
		usedBytes: used,
		use: ordered(placed.uses),
	};
}

/** How far an in-place encryption is, in whole percent; null when it is not running (done or none). A failed pass counts: it starts again. */
function percentOf(progress: ReencryptProgress): number | null {
	if (
		progress.state !== "running" &&
		progress.state !== "paused" &&
		progress.state !== "failed"
	)
		return null;
	if (progress.bytesTotal <= 0) return 0;
	return Math.min(
		100,
		Math.floor((progress.bytesDone / progress.bytesTotal) * 100),
	);
}

/** The drives of a host, each with what uses it, and the facts the rule of `eligibility` reads. */
export function analyse(host: RawHost): { list: DriveList; facts: DriveFacts } {
	const byKname = new Map<string, RawNode>();
	for (const top of host.lsblk)
		for (const node of subtree(top)) byKname.set(kname(node), node);

	const allowLoop = host.allowLoop === true;
	const disks = host.lsblk.filter(
		(n) => isDriveNode(n, allowLoop) && DEVICE_PATH.test(pathOf(n)),
	);

	// The root file system must be on a device of a drive listed here (any device under a drive counts); else nothing is known free.
	const systemKnown = (() => {
		let root: MountInfoEntry | null = null;
		for (const m of host.mounts) if (m.mountPoint === "/") root = m;
		if (root === null) return false;
		const entry = root;
		for (const disk of disks)
			for (const n of subtree(disk))
				if (mountsOf(n, [entry]).length > 0) return true;
		return false;
	})();

	const systemDisks: string[] = [];
	const stateDisks: string[] = [];
	const poolDisks: string[] = [];
	const heldDisks: string[] = [];
	const drives: Drive[] = [];
	const seen = new Set<string>();

	for (const node of disks.slice(0, DRIVES_MAX)) {
		const parts = (node.children ?? []).filter((c) => c.type === "part");
		const others = (node.children ?? []).filter((c) => c.type !== "part");
		// The whole drive (itself, its partitions and everything built on them) is placed at once, so no use of a partition is lost.
		const placedWhole = place(node, host, byKname);
		const held = placedWhole.held;
		const partitions: DrivePartition[] = [];
		for (const part of parts.slice(0, DRIVE_PARTITIONS_MAX))
			partitions.push(toPartition(part, host, byKname, false));
		// A file system, a PV or a mapping straight on the drive, with no partition table: one whole-drive entry.
		const nothingOnTop = parts.length === 0;
		const hasOwn =
			(node.fstype ?? "") !== "" ||
			(node.mountpoints ?? []).some((m) => m !== null) ||
			mountsOf(node, host.mounts).length > 0 ||
			others.length > 0;
		if (nothingOnTop && hasOwn)
			partitions.push(toPartition(node, host, byKname, true));
		const size = node.size ?? 0;
		const model = cleanText(node.model);
		const serial = cleanText(node.serial);
		const bus = busOf(node);
		const path = pathOf(node);
		let id = idOf(node, model, serial, size);
		if (seen.has(id)) id = `${id.slice(0, 100)}-${idPart(kname(node)) || "x"}`;
		seen.add(id);

		const uses = ordered([
			...placedWhole.uses,
			...partitions.flatMap((p) => p.use),
		]);
		if (uses.includes("system")) systemDisks.push(path);
		if (uses.includes("neo-state")) stateDisks.push(path);
		if (uses.includes("vm-pool")) poolDisks.push(path);
		if (held) heldDisks.push(path);

		drives.push({
			id,
			path,
			model,
			vendor: cleanText(node.vendor),
			serial,
			bus,
			sizeBytes: size,
			removable:
				node.rm ||
				node.hotplug ||
				bus === "usb" ||
				bus === "mmc" ||
				(allowLoop && isLoop(node)),
			readOnly: node.ro,
			table:
				node.pttype === "gpt" || node.pttype === "dos" ? node.pttype : null,
			tableId: cleanText(node.ptuuid),
			partitions,
			use: uses,
			changeable: false,
			lockedReason: null,
		});
	}

	// The system move and the encryption of the system disk: matched by serial and table id, never by `/dev` name.
	const move = moveFacts(
		host.move?.record ?? null,
		host.move?.broken ?? false,
		drives,
		host.now,
	);
	const encryptingPercent = host.reencrypt ? percentOf(host.reencrypt) : null;
	const addUse = (paths: readonly string[], use: DriveUse): void => {
		for (const drive of drives)
			if (paths.includes(drive.path)) drive.use = ordered([...drive.use, use]);
	};
	// A drive with the file system of a data disk, mounted or not: its disk is neod's until the owner stops using it.
	addUse(
		drives
			.filter((d) =>
				d.partitions.some(
					(p) => p.uuid !== null && host.dataUuids?.has(p.uuid) === true,
				),
			)
			.map((d) => d.path),
		"data-disk",
	);
	/** The drives of which the drive itself or a partition is one of these devices. */
	const holding = (devices: ReadonlySet<string>): string[] =>
		drives
			.filter(
				(d) =>
					devices.has(d.path) || d.partitions.some((p) => devices.has(p.path)),
			)
			.map((d) => d.path);
	addUse(holding(sharedBtrfs(host.lsblk)), "pool");
	addUse(holding(new Set(host.machineDisks ?? [])), "machine-disk");
	addUse(move.keptDisks, "old-system");
	addUse(move.moveTargetDisks, "move-target");
	const encryptingFailed = host.reencrypt?.state === "failed";
	if (encryptingPercent !== null) addUse(systemDisks, "encrypting");

	const facts: DriveFacts = {
		systemKnown,
		systemDisks,
		stateDisks,
		poolDisks,
		heldDisks,
		...(allowLoop ? { allowLoop: true } : {}),
		...(move.keptDisks.length > 0
			? { keptDisks: move.keptDisks, keptReason: move.keptReason }
			: {}),
		...(move.moveTargetDisks.length > 0
			? {
					moveTargetDisks: move.moveTargetDisks,
					moveTargetReason: move.moveTargetReason,
				}
			: {}),
		...(move.moveRecordBroken ? { moveRecordBroken: true } : {}),
		...(host.machineDisks === null ? { machineDisksUnknown: true } : {}),
		...(encryptingPercent !== null ? { encryptingPercent } : {}),
		...(encryptingFailed ? { encryptingFailed: true } : {}),
	};
	for (const drive of drives) {
		const verdict = eligibility(drive, facts);
		drive.changeable = verdict.changeable;
		drive.lockedReason = verdict.lockedReason;
	}
	return {
		list: {
			drives,
			at: host.now,
			...(move.systemMove ? { systemMove: move.systemMove } : {}),
		},
		facts,
	};
}

// ---- reading the host ------------------------------------------------------------------------------------------------------

export interface DrivesDeps {
	run: RunChild;
	/** The text of a file (at most `max` bytes, else INVALID); null when it does not exist. */
	readText: (path: string, max: number) => Promise<string | null>;
	/** The names in a folder; null when it does not exist. */
	listDir: (path: string) => Promise<string[] | null>;
	now: () => number;
	/** Test aid: whether loop devices count as drives (see `loopAllowed`). Absent: never. */
	allowLoop?: () => Promise<boolean>;
	/** Whether a program is installed (the file systems the host can make). Absent: only ext4 is offered. */
	exists?: (path: string) => Promise<boolean>;
	/** The file system ids the data disks of this host are mounted by. Absent: none. */
	dataUuids?: () => Promise<ReadonlySet<string>>;
	/** `machine-disks.ts`. Absent: none (tests that do not care). */
	machineDisks?: () => Promise<string[] | null>;
	/** The record of a system move. Absent: none (tests that do not care). */
	moveRecord?: () => Promise<MoveRecordRead>;
	/** The progress of an in-place encryption. Absent or null: none. An unreadable file counts as none (the system lock does not depend on it). */
	reencrypt?: () => Promise<ReencryptProgress | null>;
}

/**
 * The progress file of an in-place encryption, else the copy that survived the restart (the unit has not started yet after a reboot);
 * anything that is not a valid progress file reads as none.
 */
async function readReencrypt(): Promise<ReencryptProgress | null> {
	for (const path of [PB_REENCRYPT_FILE, `${PB_STATE}/reencrypt.last.json`]) {
		try {
			const text = await readRootFile({ rootUid: 0 }, path, 4096);
			if (text === null) continue;
			const parsed = ReencryptProgress.safeParse(JSON.parse(text));
			if (parsed.success) return parsed.data;
		} catch {
			// not progress: try the next file
		}
	}
	return null;
}

async function readCapped(path: string, max: number): Promise<string | null> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, "r");
	} catch {
		return null;
	}
	try {
		const buffer = Buffer.alloc(max + 1);
		let read = 0;
		while (read <= max) {
			const { bytesRead } = await handle.read(
				buffer,
				read,
				max + 1 - read,
				null,
			);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		if (read > max)
			throw new NeoError("INVALID", "A file of the host is too large to read");
		return buffer.subarray(0, read).toString("utf8");
	} finally {
		await handle.close().catch(() => {});
	}
}

export const defaultDrivesDeps = (): DrivesDeps => ({
	run: runChild,
	readText: readCapped,
	listDir: async (path) => {
		try {
			return await readdir(path);
		} catch {
			return null;
		}
	},
	now: Date.now,
	moveRecord: () => readMoveRecord(),
	dataUuids: () => readDataDiskUuids("/etc/systemd/system"),
	machineDisks: () => readMachineDisks(),
	reencrypt: readReencrypt,
	allowLoop: () => loopAllowed(),
	exists: async (path) => {
		try {
			await access(path, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	},
});

/** The root-owned marker that turns the loop-device test aid on. Absent on a real install. */
export const ALLOW_LOOP_FILE = "/etc/neo/drives-allow-loop";

/**
 * The test aid of D2: loop devices count as drives (removable, and free of the system rule) only while `ALLOW_LOOP_FILE` exists and
 * is a regular file (`lstat`: a link does not count) that root owns and no one else can write. The real-host test makes it on the
 * dev target; nothing in the installer does.
 */
export async function loopAllowed(
	path: string = ALLOW_LOOP_FILE,
	rootUid = 0,
	stat: (p: string) => Promise<Stats> = lstat,
): Promise<boolean> {
	try {
		const info = await stat(path);
		return info.isFile() && info.uid === rootUid && (info.mode & 0o022) === 0;
	} catch {
		return false;
	}
}

/** The programs that make a file system, by name. ext4 (e2fsprogs) is always there; the other two are optional parts (stage 63). */
export const DRIVE_MKFS: Record<"ext4" | "exfat" | "vfat", string> = {
	ext4: "/usr/sbin/mkfs.ext4",
	exfat: "/usr/sbin/mkfs.exfat",
	vfat: "/usr/sbin/mkfs.vfat",
};

/** The file systems this host can make: ext4 always, the others when their program is installed. */
export async function availableFormats(
	exists: ((path: string) => Promise<boolean>) | undefined,
): Promise<("ext4" | "exfat" | "vfat")[]> {
	const out: ("ext4" | "exfat" | "vfat")[] = ["ext4"];
	if (!exists) return out;
	if (await exists(DRIVE_MKFS.exfat)) out.push("exfat");
	if (await exists(DRIVE_MKFS.vfat)) out.push("vfat");
	return out;
}

/** Reads everything about the drives of the host and puts it together. `lsblk` failing is an error; every other source may be missing. */
export async function readHost(deps: DrivesDeps): Promise<RawHost> {
	const lsblkRun = await deps.run({
		file: DRIVES_FIXED.lsblk,
		args: [...LSBLK_ARGS],
		timeoutMs: DRIVES_LIMITS.lsblkTimeoutMs,
		maxOutputBytes: DRIVES_LIMITS.lsblkMaxOutputBytes,
		label: "lsblk",
	});
	if (lsblkRun.code !== 0)
		throw new NeoError("UNAVAILABLE", "lsblk could not list the drives");
	const lsblk = parseLsblk(lsblkRun.stdout);

	const max = DRIVES_LIMITS.fileMaxBytes;
	const [swaps, mountinfo, mdstat] = await Promise.all([
		deps.readText(DRIVES_FIXED.swaps, max),
		deps.readText(DRIVES_FIXED.mountinfo, max),
		deps.readText(DRIVES_FIXED.mdstat, max),
	]);
	// The mount table is what tells the system's drive from a free one: without it nothing can be said, so it is an error.
	if (mountinfo === null)
		throw new NeoError("UNAVAILABLE", "The mount table could not be read");

	let pvs = new Set<string>();
	try {
		const out = await deps.run({
			file: DRIVES_FIXED.pvs,
			args: [...PVS_ARGS],
			timeoutMs: DRIVES_LIMITS.pvsTimeoutMs,
			maxOutputBytes: DRIVES_LIMITS.pvsMaxOutputBytes,
			label: "pvs",
		});
		if (out.code === 0) pvs = parsePvs(out.stdout);
	} catch {
		// LVM is not installed, or its tools cannot run in the sandbox: the lsblk tree (LVM2_member, lvm volumes) still shows LVM.
	}

	const holders: Record<string, string[]> = {};
	// /sys/block/<disk>/holders and /sys/block/<disk>/<partition>/holders: who has opened the drive or the partition.
	const places: { name: string; dir: string }[] = [];
	const allowLoop = deps.allowLoop ? await deps.allowLoop() : false;
	for (const top of lsblk) {
		if (!isDriveNode(top, allowLoop)) continue;
		const disk = `${DRIVES_FIXED.sysBlock}/${kname(top)}`;
		places.push({ name: kname(top), dir: `${disk}/holders` });
		for (const part of top.children ?? [])
			if (part.type === "part" && KNAME.test(kname(part)))
				places.push({
					name: kname(part),
					dir: `${disk}/${kname(part)}/holders`,
				});
	}
	for (const { name, dir } of places.slice(0, DRIVES_LIMITS.maxSysEntries)) {
		const listed = await deps.listDir(dir);
		if (listed && listed.length > 0)
			holders[name] = listed
				.filter((h) => KNAME.test(h))
				.slice(0, DRIVES_LIMITS.maxSysEntries);
	}

	const move = deps.moveRecord ? await deps.moveRecord() : undefined;
	const reencrypt = deps.reencrypt ? await deps.reencrypt() : null;
	const dataUuids = deps.dataUuids ? await deps.dataUuids() : undefined;
	const machineDisks = deps.machineDisks
		? await deps.machineDisks()
		: undefined;
	return {
		lsblk,
		...(dataUuids && dataUuids.size > 0 ? { dataUuids } : {}),
		...(machineDisks === undefined ? {} : { machineDisks }),
		...(move ? { move } : {}),
		...(reencrypt ? { reencrypt } : {}),
		swaps: swaps === null ? [] : parseSwaps(swaps),
		mounts: parseMountinfo(mountinfo),
		mdMembers: mdstat === null ? new Set() : parseMdstat(mdstat),
		pvs,
		holders,
		now: deps.now(),
		...(allowLoop ? { allowLoop: true } : {}),
	};
}

/** The drives of the host as the page and D2 see them, with the facts the rule of `eligibility` used (D2 calls `eligibility` again with them). */
export async function readDrives(
	deps: DrivesDeps,
): Promise<{ list: DriveList; facts: DriveFacts }> {
	return analyse(await readHost(deps));
}

export function createDrivesModule(
	deps: DrivesDeps,
): OpsModule & { ops: Pick<Handlers, "disk.drives"> } {
	return {
		ops: {
			async "disk.drives"() {
				const { list } = await readDrives(deps);
				return { ...list, formats: await availableFormats(deps.exists) };
			},
		},
		unitNames: [],
	};
}

export const defaultDrivesModule = (): ReturnType<typeof createDrivesModule> =>
	createDrivesModule(defaultDrivesDeps());

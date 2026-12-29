import {
	IsoName,
	isVmDiskPool,
	NeoError,
	type PoolName,
	VM_DISK_POOLS,
	type VmPoolName,
	vmPoolDir,
	vmVolumeOfRef,
	vmVolumeRef,
} from "@neo/shared";
import type { VmDriver } from "../ports.js";
import { poolDir } from "./parse.js";
import { type El, parseXml } from "./xml/edit.js";

// A qcow2 image names other files in its own header: a backing file (what a snapshot overlay is made of) and, rarely, an external
// data file. Libvirt runs as root and, for a disk whose definition says nothing about its backing chain, reads the header and
// opens and relabels whatever it names; QEMU then lets the guest read it. The volumes of a second box are written by box 1, and
// box 1 may have been taken over, so a volume that is about to be opened as qcow2 (a disk whose definition says qcow2, a copy of a
// volume said to be qcow2) is looked at first: it must be a qcow2 image, and its header must name nothing, or a volume of the
// same pool of machine disks (that is where snapshot overlays and their bases live), whose own header is looked at in turn. Only the first bytes
// of a volume are read.
//
// A volume said to be raw is never looked at: no tool decides its format by its content (`storage.ts`, `routeOf`), so whatever a
// guest or box 1 wrote into it is data. That is also why a raw disk of a machine can never be a link of a qcow2 chain: its guest
// would write the header that the chain is opened by (`rawDisks`).

const MAGIC = 0x514649fb;
/** The header, its extensions and the backing file's name are all in the first cluster, at most 2 MiB (`cluster_bits` 21). */
const HEAD_BYTES = 2 * 1024 * 1024;
const EXT_END = 0;
const EXT_BACKING_FORMAT = 0xe2792aca;
const EXT_DATA_FILE = 0x44415441;
const INCOMPATIBLE_DATA_FILE = 4n;
/** QEMU's own limit is 1023 bytes; qemu-img also stops a chain at this depth in spirit (a chain that long is a mistake). */
const BACKING_NAME_MAX = 1023;
const MAX_CHAIN = 32;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export interface Qcow2Head {
	/** The header names nothing to follow (not a qcow2 image, or one with no backing file and no data file). */
	backing: string | null;
	backingFormat: string | null;
	/** True when `magic` was found. */
	qcow2: boolean;
	/** The types of the header extensions, in the order they are listed. */
	extensions: number[];
}

const refuse = (why: string): NeoError =>
	new NeoError("INVALID", `That disk image is not safe to use: ${why}`);

/** What the first bytes of an image say about other files. Throws INVALID for a qcow2 header that cannot be trusted. */
export function readQcow2Head(head: Buffer): Qcow2Head {
	if (head.length < 4 || head.readUInt32BE(0) !== MAGIC)
		return {
			backing: null,
			backingFormat: null,
			qcow2: false,
			extensions: [],
		};
	if (head.length < 72) throw refuse("its header is cut short");
	const version = head.readUInt32BE(4);
	if (version !== 2 && version !== 3)
		throw refuse(`it has the qcow version ${version}`);
	const backingOffset = head.readBigUInt64BE(8);
	const backingSize = head.readUInt32BE(16);
	let extensionsAt = 72;
	if (version === 3) {
		if (head.length < 104) throw refuse("its header is cut short");
		if ((head.readBigUInt64BE(72) & INCOMPATIBLE_DATA_FILE) !== 0n)
			throw refuse("it keeps its data in another file");
		extensionsAt = head.readUInt32BE(100);
		if (extensionsAt < 104 || extensionsAt > head.length)
			throw refuse("its header length is wrong");
	}
	let backingFormat: string | null = null;
	const extensions: number[] = [];
	let at = extensionsAt;
	// The walk is bounded by the bytes read (every step moves 8 bytes on at least). It ends at the end marker; a list that runs out of
	// bytes without one is refused, never taken as "nothing more": libvirt reads the list on its own and must not find anything in it
	// that this walk did not look at.
	for (;;) {
		if (at + 8 > head.length) throw refuse("its header extensions do not end");
		const type = head.readUInt32BE(at);
		const size = head.readUInt32BE(at + 4);
		if (type === EXT_END) break;
		extensions.push(type);
		if (at + 8 + size > head.length)
			throw refuse("a header extension is cut short");
		if (type === EXT_DATA_FILE)
			throw refuse("it keeps its data in another file");
		if (type === EXT_BACKING_FORMAT)
			backingFormat = head.toString("latin1", at + 8, at + 8 + size);
		at += 8 + ((size + 7) & ~7);
	}
	if (backingOffset === 0n) {
		if (backingSize !== 0) throw refuse("its backing file entry is broken");
		return { backing: null, backingFormat, qcow2: true, extensions };
	}
	if (backingSize < 1 || backingSize > BACKING_NAME_MAX)
		throw refuse("its backing file name is broken");
	if (backingOffset + BigInt(backingSize) > BigInt(head.length))
		throw refuse("its backing file name is not in the header");
	const start = Number(backingOffset);
	return {
		backing: head.toString("latin1", start, start + backingSize),
		backingFormat,
		qcow2: true,
		extensions,
	};
}

/**
 * The volume a backing file name stands for, in the pool of machine disks the image itself is in, or throws. Only a plain file name or
 * its full path in the pool's folder is accepted: no other folder, no `..`, no URL, no `json:` pseudo-file, no protocol prefix.
 */
function backingVolume(name: string, pool: PoolName): string {
	if (!isVmDiskPool(pool))
		throw refuse("it needs a file that is not in the machines' storage pool");
	const dir = `${vmPoolDir(pool)}/`;
	if (name.startsWith("/")) {
		if (
			name.startsWith(dir) &&
			IsoName.safeParse(name.slice(dir.length)).success
		)
			return name.slice(dir.length);
		throw refuse("it needs a file that is not in the machines' storage pool");
	}
	// a relative name is relative to the image's own folder
	if (PLAIN_NAME.test(name) && !name.includes("..")) return name;
	throw refuse("it needs a file that is not in the machines' storage pool");
}

/** The first bytes of a volume (the stream is closed after that; nothing more is downloaded). `max` less than the head reads less. */
export async function headOf(
	vm: Pick<VmDriver, "readVolume">,
	pool: PoolName,
	name: string,
	max: number = HEAD_BYTES,
): Promise<Buffer> {
	const read = await vm.readVolume(pool, name);
	const parts: Buffer[] = [];
	let got = 0;
	try {
		for await (const chunk of read.stream) {
			const buf =
				typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
			parts.push(buf);
			got += buf.length;
			if (got >= max) break;
		}
	} catch (error) {
		// a small file that a running guest made longer while it was read: its first bytes (all the head needs) came, only the count
		// at the end differs (review m-K). A file that came short is still an error.
		const grew =
			error instanceof NeoError &&
			error.code === "INTERNAL" &&
			got >= Math.min(read.bytes, max);
		if (!grew) throw error;
	} finally {
		read.stream.destroy();
	}
	return Buffer.concat(parts).subarray(0, max);
}

export type DiskFormat = "qcow2" | "raw";

interface Link {
	pool: PoolName;
	name: string;
}

export interface ChainLink {
	pool: PoolName;
	name: string;
	/** Opened as qcow2 (its header is read and followed); false for a base that its overlay says is raw. */
	qcow2: boolean;
}

export interface GuardOptions {
	/** Called for every link before its first bytes are read (the agent takes the link's lock there, so nobody writes it meanwhile). */
	enter?: (link: ChainLink) => Promise<void>;
	/** Volumes (`vmVolumeRef`) that a machine has as a raw disk: its guest writes them, so none may be opened as qcow2. */
	rawDisks?: ReadonlySet<string>;
}

/**
 * Follows the qcow2 chain that starts at `first` and refuses what any link names outside the pool, a link said to be qcow2 that is
 * not a qcow2 image, and a qcow2 link that is a raw disk of a machine. `visit` is told every link that is followed.
 */
async function walkChain(
	vm: Pick<VmDriver, "readVolume">,
	first: Link,
	opts: GuardOptions & { visit?: (link: ChainLink) => void } = {},
): Promise<void> {
	const seen = new Set<string>();
	let next: ChainLink | null = { ...first, qcow2: true };
	for (let depth = 0; next; depth++) {
		const key = `${next.pool}/${next.name}`;
		if (depth >= MAX_CHAIN || seen.has(key))
			throw refuse("its chain of backing files is too long");
		seen.add(key);
		await opts.enter?.(next);
		opts.visit?.(next);
		if (
			next.qcow2 &&
			isVmDiskPool(next.pool) &&
			opts.rawDisks?.has(vmVolumeRef(next.pool, next.name))
		)
			throw refuse(
				"a machine uses one of its files as a raw disk, which its guest can write",
			);
		let head: Buffer;
		try {
			// a base that is said to be raw has no header to read: it only has to be there
			head = await headOf(
				vm,
				next.pool,
				next.name,
				next.qcow2 ? HEAD_BYTES : 1,
			);
		} catch (error) {
			if (error instanceof NeoError && error.code === "NOT_FOUND") {
				// the volume itself is not there: nothing to follow, and the driver says so itself when it is asked to use it
				if (depth === 0) return;
				throw refuse("its backing file is not a volume of the storage pool");
			}
			throw error;
		}
		if (!next.qcow2) return;
		const info = readQcow2Head(head);
		// libvirt and QEMU are told it is qcow2: then it is one (a guest or box 1 wrote something else into it)
		if (!info.qcow2)
			throw refuse("it is said to be qcow2 but is not a qcow2 image");
		if (!info.backing) return;
		if (info.backingFormat !== "qcow2" && info.backingFormat !== "raw")
			throw refuse("it does not say what format its backing file has");
		next = {
			pool: next.pool,
			name: backingVolume(info.backing, next.pool),
			qcow2: info.backingFormat === "qcow2",
		};
	}
}

/**
 * Refuses a volume that is going to be opened as `format` when that is not safe. `raw`: nothing to look at (it is opened as raw,
 * whatever a guest or box 1 wrote into it). `qcow2`: the volume must be a qcow2 image whose header (and that of every base in its
 * chain) names nothing outside the pool it is in and no data file, and no link that is opened as qcow2 may be a raw disk of a
 * machine (`opts.rawDisks`). A volume that is not there has nothing to follow (the driver refuses it itself); a base that is not
 * there is refused. Returns the volumes that are opened as qcow2 (the volume and its qcow2 bases), by `vmVolumeRef`.
 */
export async function assertVolumeSelfContained(
	vm: Pick<VmDriver, "readVolume">,
	pool: PoolName,
	name: string,
	format: DiskFormat,
	opts: GuardOptions = {},
): Promise<string[]> {
	if (format === "raw") return [];
	if (format !== "qcow2") throw refuse("its format is neither raw nor qcow2");
	// the image library holds raw images only: nothing outside the machines' pool is ever opened as qcow2 (a chain that started in
	// the library could end at a disk of a machine)
	if (!isVmDiskPool(pool))
		throw refuse("only the machines' storage pool holds qcow2 images");
	const links: string[] = [];
	await walkChain(
		vm,
		{ pool, name },
		{
			...opts,
			visit: (link) => {
				if (link.qcow2 && isVmDiskPool(link.pool))
					links.push(vmVolumeRef(link.pool, link.name));
			},
		},
	);
	return links;
}

/**
 * The volumes a disk of the machines' pools needs (`ref`: `vmVolumeRef`), as its definition opens it: itself, and for a qcow2 disk the bases of its chain (what a machine
 * that uses it holds on to). An unsafe or broken chain (INVALID) and a missing volume (NOT_FOUND) end the walk at the last link it
 * reached (each link is listed before it is read); any other error (libvirt busy, a timeout) is thrown, so a caller fails closed
 * instead of missing the bases below the link it could not read.
 */
export async function chainOf(
	vm: Pick<VmDriver, "readVolume">,
	ref: string,
	format: DiskFormat | null,
): Promise<ChainLink[]> {
	const { pool, volume: name } = vmVolumeOfRef(ref);
	if (format !== "qcow2") return [{ pool, name, qcow2: false }];
	const links: ChainLink[] = [];
	await walkChain(
		vm,
		{ pool, name },
		{ visit: (link) => links.push(link) },
	).catch((error: unknown) => {
		if (
			error instanceof NeoError &&
			(error.code === "INVALID" || error.code === "NOT_FOUND")
		)
			return;
		throw error;
	});
	return links;
}

const kids = (el: El, name: string): El[] =>
	el.children.filter((c): c is El => typeof c !== "string" && c.name === name);

export interface DiskUse {
	/** By `vmVolumeRef`. */
	volume: string;
	/** What the definition says the disk is (its `driver type`), or null when it does not say. */
	format: DiskFormat | null;
}

/**
 * The volume of `pool` a `<source>` names: a file in the pool's folder (`file='<dir>/<name>'`) or the pool's volume (`pool=` and
 * `volume=`, how older definitions name it). Null for anything else.
 */
export function sourceVolume(
	source: El,
	pool: VmPoolName | "neo-iso",
): string | null {
	const dir = `${poolDir(pool)}/`;
	const file = source.attrs.file ?? "";
	const name = file.startsWith(dir)
		? file.slice(dir.length)
		: source.attrs.pool === pool
			? (source.attrs.volume ?? "")
			: "";
	return name !== "" && IsoName.safeParse(name).success ? name : null;
}

/** The volume of any pool of machine disks a `<source>` names, by `vmVolumeRef`. */
export function sourceVmVolume(source: El): string | null {
	for (const pool of VM_DISK_POOLS) {
		const volume = sourceVolume(source, pool);
		if (volume !== null) return vmVolumeRef(pool, volume);
	}
	return null;
}

/**
 * The volumes of the machines' pools that the hard disks of a definition use (other files are for the audit to report). `xml` is a
 * definition, or a parsed `<domain>` / `<inactiveDomain>` element (of a snapshot).
 */
export function hardDiskVolumes(xml: string | El): DiskUse[] {
	const root = typeof xml === "string" ? parseXml(xml) : xml;
	const found: DiskUse[] = [];
	for (const devices of kids(root, "devices"))
		for (const disk of kids(devices, "disk")) {
			if ((disk.attrs.device ?? "disk") !== "disk") continue;
			const type = kids(disk, "driver")[0]?.attrs.type;
			const format = type === "qcow2" || type === "raw" ? type : null;
			for (const source of kids(disk, "source")) {
				const volume = sourceVmVolume(source);
				if (volume !== null) found.push({ volume, format });
			}
		}
	return found;
}

/**
 * Looks at the hard disks of a definition about to be defined or opened (see `assertVolumeSelfContained`; a disk whose format the
 * definition does not give as raw or qcow2 is refused, the audit allows no other). Call it after the audit. Returns the volumes that
 * its qcow2 disks open as qcow2.
 */
export async function assertDefinitionDisksSelfContained(
	vm: Pick<VmDriver, "readVolume">,
	disks: readonly DiskUse[],
	opts: GuardOptions = {},
): Promise<Set<string>> {
	const links = new Set<string>();
	const done = new Set<string>();
	for (const { volume, format } of disks) {
		const key = `${volume}/${format}`;
		if (done.has(key)) continue;
		done.add(key);
		if (format !== "raw" && format !== "qcow2")
			throw refuse("its format is neither raw nor qcow2");
		const at = vmVolumeOfRef(volume);
		for (const link of await assertVolumeSelfContained(
			vm,
			at.pool,
			at.volume,
			format,
			opts,
		))
			links.add(link);
	}
	return links;
}

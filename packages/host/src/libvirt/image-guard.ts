import { IsoName, NeoError, type PoolName } from "@neo/shared";
import type { VmDriver } from "../ports.js";
import { POOL_DIRS } from "./parse.js";
import { type El, parseXml } from "./xml/edit.js";

// A qcow2 image names other files in its own header: a backing file (what a snapshot overlay is made of) and, rarely, an external
// data file. Libvirt runs as root and, for a disk whose definition says nothing about its backing chain, reads the header and
// opens and relabels whatever it names; QEMU then lets the guest read it. The volumes of a second box are written by box 1, and
// box 1 may have been taken over, so every image that is about to become a disk of a machine (or is written into a pool) is looked
// at first: the header must name nothing, or a volume of the `neo-vms` pool (that is where snapshot overlays and their bases live),
// whose own header is looked at in turn. Only the first bytes of a volume are read.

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
}

const refuse = (why: string): NeoError =>
	new NeoError("INVALID", `That disk image is not safe to use: ${why}`);

/** What the first bytes of an image say about other files. Throws INVALID for a qcow2 header that cannot be trusted. */
export function readQcow2Head(head: Buffer): Qcow2Head {
	if (head.length < 4 || head.readUInt32BE(0) !== MAGIC)
		return { backing: null, backingFormat: null, qcow2: false };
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
	let at = extensionsAt;
	// The walk is bounded by the bytes read (every step moves 8 bytes on at least). It ends at the end marker; a list that runs out of
	// bytes without one is refused, never taken as "nothing more": libvirt reads the list on its own and must not find anything in it
	// that this walk did not look at.
	for (;;) {
		if (at + 8 > head.length) throw refuse("its header extensions do not end");
		const type = head.readUInt32BE(at);
		const size = head.readUInt32BE(at + 4);
		if (type === EXT_END) break;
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
		return { backing: null, backingFormat, qcow2: true };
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
	};
}

/**
 * The volume of the `neo-vms` pool a backing file name stands for, or throws. Only a plain file name or its full path in the pool's
 * folder is accepted: no other folder, no `..`, no URL, no `json:` pseudo-file, no protocol prefix.
 */
function backingVolume(name: string, pool: PoolName): string {
	const dir = `${POOL_DIRS["neo-vms"]}/`;
	if (name.startsWith("/")) {
		if (
			name.startsWith(dir) &&
			IsoName.safeParse(name.slice(dir.length)).success
		)
			return name.slice(dir.length);
		throw refuse("it needs a file that is not in the machines' storage pool");
	}
	// a relative name is relative to the image's own folder
	if (pool === "neo-vms" && PLAIN_NAME.test(name) && !name.includes(".."))
		return name;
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
	} finally {
		read.stream.destroy();
	}
	return Buffer.concat(parts).subarray(0, max);
}

/** How many bytes of a volume's start decide what its header says. */
export const HEAD_SIZE = HEAD_BYTES;

export type DiskFormat = "qcow2" | "raw";

interface Link {
	pool: PoolName;
	name: string;
}

/**
 * Follows the backing chain of a volume and refuses what the header of any link names outside the pool. `head` stands for the first
 * bytes of the first link when they are not (yet) in the volume: the write of a volume checks the bytes before they are written.
 * `visit` is told every link that was followed, the first one included.
 */
async function walkChain(
	vm: Pick<VmDriver, "readVolume">,
	first: Link,
	opts: { head?: Buffer; visit?: (link: Link) => void } = {},
): Promise<void> {
	const seen = new Set<string>();
	let next: (Link & { raw: boolean }) | null = { ...first, raw: false };
	for (let depth = 0; next; depth++) {
		const key = `${next.pool}/${next.name}`;
		if (depth >= MAX_CHAIN || seen.has(key))
			throw refuse("its chain of backing files is too long");
		seen.add(key);
		opts.visit?.(next);
		let head: Buffer;
		try {
			// a base that is said to be raw has no header to read: it only has to be there
			head =
				depth === 0 && opts.head
					? opts.head
					: await headOf(vm, next.pool, next.name, next.raw ? 1 : HEAD_BYTES);
		} catch (error) {
			if (error instanceof NeoError && error.code === "NOT_FOUND") {
				// the volume itself is not there: nothing to follow, and the driver says so itself when it is asked to use it
				if (depth === 0) return;
				throw refuse("its backing file is not a volume of the storage pool");
			}
			throw error;
		}
		if (next.raw) return;
		const info = readQcow2Head(head);
		if (!info.backing) return;
		if (info.backingFormat !== "qcow2" && info.backingFormat !== "raw")
			throw refuse("it does not say what format its backing file has");
		next = {
			pool: "neo-vms",
			name: backingVolume(info.backing, next.pool),
			raw: info.backingFormat === "raw",
		};
	}
}

/**
 * Refuses a volume whose qcow2 header (or that of a volume in its backing chain) names a file outside the `neo-vms` pool or a
 * data file. A raw image or one with no backing file passes. A volume that is not there has nothing to follow (the driver refuses it itself); a base that is not there is refused.
 *
 * `format` is how the volume is going to be opened. A disk that a definition says is `raw` is opened as raw (QEMU never looks at
 * its content, whatever a guest wrote into it), so there is nothing to check; one that says `qcow2` is checked. Without a format
 * (a copy, a resize or an info call: libvirt decides by what the file looks like) the content decides.
 */
export async function assertVolumeSelfContained(
	vm: Pick<VmDriver, "readVolume">,
	pool: PoolName,
	name: string,
	format?: DiskFormat | null,
): Promise<void> {
	if (format === "raw") return;
	await walkChain(vm, { pool, name });
}

/**
 * The same for bytes that are about to be written into the volume `name`: `head` is what its first bytes will be. The bases are
 * read from their volumes (a base that is `name` itself is the new bytes).
 */
export async function assertHeadSelfContained(
	vm: Pick<VmDriver, "readVolume">,
	pool: PoolName,
	name: string,
	head: Buffer,
): Promise<void> {
	await walkChain(vm, { pool, name }, { head });
}

/** The volumes a disk of `neo-vms` needs: itself and the bases of its chain (what a machine that uses it holds on to). Never throws for a chain it cannot follow. */
export async function chainOf(
	vm: Pick<VmDriver, "readVolume">,
	name: string,
): Promise<string[]> {
	const names: string[] = [];
	await walkChain(
		vm,
		{ pool: "neo-vms", name },
		{
			visit: (link) => {
				if (link.pool === "neo-vms") names.push(link.name);
			},
		},
	).catch(() => undefined);
	return names;
}

const kids = (el: El, name: string): El[] =>
	el.children.filter((c): c is El => typeof c !== "string" && c.name === name);

export interface DiskUse {
	volume: string;
	/** What the definition says the disk is (its `driver type`), or null when it does not say. */
	format: DiskFormat | null;
}

/** The volumes of the machines' pool that the hard disks of a definition use (other files are for the audit to report). */
export function hardDiskVolumes(xml: string): DiskUse[] {
	const root = parseXml(xml);
	const dir = `${POOL_DIRS["neo-vms"]}/`;
	const found: DiskUse[] = [];
	for (const devices of kids(root, "devices"))
		for (const disk of kids(devices, "disk")) {
			if ((disk.attrs.device ?? "disk") !== "disk") continue;
			const type = kids(disk, "driver")[0]?.attrs.type;
			const format = type === "qcow2" || type === "raw" ? type : null;
			for (const source of kids(disk, "source")) {
				const file = source.attrs.file ?? "";
				if (
					file.startsWith(dir) &&
					IsoName.safeParse(file.slice(dir.length)).success
				)
					found.push({ volume: file.slice(dir.length), format });
			}
		}
	return found;
}

/** Looks at every hard disk of a definition about to be defined (see `assertVolumeSelfContained`). Call it after the audit. */
export async function assertDefinitionDisksSelfContained(
	vm: Pick<VmDriver, "readVolume">,
	xml: string,
): Promise<void> {
	const done = new Set<string>();
	for (const { volume, format } of hardDiskVolumes(xml)) {
		const key = `${volume}/${format}`;
		if (done.has(key)) continue;
		done.add(key);
		await assertVolumeSelfContained(vm, "neo-vms", volume, format);
	}
}

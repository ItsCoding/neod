import { type FileHandle, open } from "node:fs/promises";
import { readQcow2Head } from "@neo/host";
import { type ImageFormat, NeoError } from "@neo/shared";

// What a disk image says about itself, read by neod's own code before any tool opens the file. An image from outside is hostile: its head
// can name other files (`/var/lib/neo/secret.key`), whose bytes `qemu-img` would then put into the new disk, and until CVE-2024-4467 was
// fixed even `qemu-img info` opened a file that a header named. So the head is read here first, and an image that names any other file, or
// says something that cannot be trusted, is refused before a program is started.
//
// Every number in a head is the file's word: each place and length is checked against the size of the file and a fixed limit before it is
// used, and all that is read of one file stays below `MAX_HEAD_BYTES`.
//
// The first bytes decide the format only for a file that came from outside as a whole. They are never asked about a disk that a guest
// writes: there the definition says the format.

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;
const SECTOR = 512;
/** The largest disk a machine may have; a head that claims more is refused. */
const MAX_DISK_GIB = 4096;
/** All that is read of one image, whatever its head says. */
export const MAX_HEAD_BYTES = 4 * MIB;

/** What the owner reads for a format. */
const LABEL: Record<ImageFormat, string> = {
	qcow2: "QCOW2",
	raw: "raw",
	vmdk: "VMDK",
	vhdx: "VHDX",
	vhd: "VHD",
};
const BY_EXTENSION: Record<string, ImageFormat> = {
	qcow2: "qcow2",
	raw: "raw",
	vmdk: "vmdk",
	vhd: "vhd",
	vhdx: "vhdx",
};
/** The name `qemu-img -f` knows a format by. */
export const qemuFormat = (format: ImageFormat): string =>
	format === "vhd" ? "vpc" : format;

export interface ImageHead {
	format: ImageFormat;
	/** The size of the disk in the image. */
	virtualBytes: number;
}

const refuse = (why: string): NeoError =>
	new NeoError("INVALID", `That image cannot be used: ${why}`);

/**
 * The format a file name says: `a.qcow2.xz` and `a.vmdk` say what is inside. Null when the name says nothing: `.img` stands for a raw disk
 * as well as for QCOW2 (the makers of cloud images), and any other ending for nothing.
 */
export function formatFromName(name: string): ImageFormat | null {
	const ext = /\.([a-z0-9]+)$/i.exec(name.replace(/\.xz$/i, ""))?.[1];
	return BY_EXTENSION[ext?.toLowerCase() ?? ""] ?? null;
}

/** Reads places of one file, never outside it and never more than `MAX_HEAD_BYTES` in all. */
class Places {
	constructor(
		private readonly handle: FileHandle,
		readonly size: number,
		private readonly seen: { bytes: number },
	) {}

	async at(offset: bigint | number, length: number): Promise<Buffer> {
		const from = BigInt(offset);
		if (from < 0n || length < 0 || from + BigInt(length) > BigInt(this.size))
			throw refuse("its header points outside the file");
		if (this.seen.bytes + length > MAX_HEAD_BYTES)
			throw refuse("its header is too long");
		this.seen.bytes += length;
		const out = Buffer.alloc(length);
		let got = 0;
		while (got < length) {
			const { bytesRead } = await this.handle.read(
				out,
				got,
				length - got,
				Number(from) + got,
			);
			if (bytesRead === 0) throw refuse("the file is cut short");
			got += bytesRead;
		}
		return out;
	}

	/** The bytes from the start, as many as there are up to `length`. */
	start(length: number): Promise<Buffer> {
		return this.at(0, Math.min(length, this.size));
	}
}

/** A claimed size as a number neod can work with. */
function sizeOf(claimed: bigint): number {
	if (claimed < 1n) throw refuse("it says its size is 0");
	if (claimed > BigInt(MAX_DISK_GIB) * BigInt(GIB))
		throw refuse(`it is larger than ${MAX_DISK_GIB} GiB`);
	return Number(claimed);
}

/** The format the content says, null when it is none that neod knows (then it is raw). */
function formatFromContent(first: Buffer): ImageFormat | null {
	const text = first.toString("latin1", 0, 8);
	if (text.startsWith("QFI\xfb")) return "qcow2";
	if (text.startsWith("KDMV")) return "vmdk";
	if (text === "vhdxfile") return "vhdx";
	return text === "conectix" ? "vhd" : null;
}

/** The header, its extensions and the name of a backing file lie in the first cluster, which has at most 2 MiB. */
const QCOW2_HEAD = 2 * MIB;
/** dirty, corrupt, data file, compression type, extended L2 entries: every other bit asks for something nobody knows. */
const QCOW2_KNOWN = 0b11111n;
const QCOW2_CORRUPT = 2n;
const QCOW2_LUKS = 0x0537be77;
/** QEMU's own limit for the first table. */
const QCOW2_MAX_L1 = 32 * MIB;

async function qcow2(file: Places): Promise<bigint> {
	const head = await file.start(QCOW2_HEAD);
	let read: ReturnType<typeof readQcow2Head>;
	try {
		read = readQcow2Head(head);
	} catch (error) {
		throw error instanceof NeoError
			? refuse(
					error.message.replace(/^That disk image is not safe to use: /, ""),
				)
			: error;
	}
	if (read.backing !== null || read.backingFormat !== null)
		throw refuse("it needs a backing file");
	if (head.readUInt32BE(32) !== 0 || read.extensions.includes(QCOW2_LUKS))
		throw refuse("it is encrypted");
	const features = head.readUInt32BE(4) >= 3 ? head.readBigUInt64BE(72) : 0n;
	if ((features & ~QCOW2_KNOWN) !== 0n)
		throw refuse("it needs a feature that is not known");
	if ((features & QCOW2_CORRUPT) !== 0n)
		throw refuse("it is marked as damaged");
	const clusterBits = head.readUInt32BE(20);
	if (clusterBits < 9 || clusterBits > 21)
		throw refuse("its cluster size is wrong");
	const tableBytes = head.readUInt32BE(36) * 8;
	if (tableBytes > QCOW2_MAX_L1) throw refuse("its first table is too long");
	const tableAt = head.readBigUInt64BE(40);
	if (tableAt + BigInt(tableBytes) > BigInt(file.size))
		throw refuse("its header points outside the file");
	return head.readBigUInt64BE(24);
}

/** The footer of a VMDK counts instead of its header when the grain directory is "at the end". */
const VMDK_AT_END = 0xffffffffffffffffn;
const VMDK_FOOTER = 3;
/** QEMU reads this much from byte 512 for the name of a parent, wherever the header says the descriptor is. */
const VMDK_PARENT_PLACE = 20 * SECTOR;
const VMDK_MAX_DESCRIPTOR = MIB;
/** The only layouts that keep everything in the one file. */
const VMDK_ONE_FILE = new Set(["monolithicsparse", "streamoptimized"]);

async function vmdk(file: Places): Promise<bigint> {
	const header = await file.at(0, SECTOR);
	const version = header.readUInt32LE(4);
	if (version < 1 || version > 3)
		throw refuse(`it has the VMDK version ${version}`);
	const sectors = header.readBigUInt64LE(12);
	// with a size of 0 QEMU opens the files that the descriptor names
	if (sectors === 0n) throw refuse("it says its size is 0");
	if (header.readBigUInt64LE(56) === VMDK_AT_END) {
		// QEMU counts the footer's place in whole sectors from the end: in any other file it would read another one than neod
		if (file.size % SECTOR !== 0) throw refuse("it is cut off");
		const footer = await file.at(file.size - 3 * SECTOR, 2 * SECTOR);
		const own = footer.subarray(SECTOR);
		if (
			footer.readUInt32LE(8) !== 0 ||
			footer.readUInt32LE(12) !== VMDK_FOOTER ||
			own.toString("latin1", 0, 4) !== "KDMV"
		)
			throw refuse("its footer is broken");
		const end = own.readBigUInt64LE(12);
		if (end === 0n) throw refuse("it says its size is 0");
		if (end !== sectors || own.readUInt32LE(4) !== version)
			throw refuse("its footer and its header differ");
	}
	const grain = header.readBigUInt64LE(20);
	if (grain < 1n || grain > 0x200000n) throw refuse("its grain size is wrong");

	const descriptorAt = header.readBigUInt64LE(28);
	const descriptorBytes = header.readBigUInt64LE(36) * BigInt(SECTOR);
	if (
		descriptorAt === 0n ||
		descriptorBytes === 0n ||
		descriptorBytes > BigInt(VMDK_MAX_DESCRIPTOR)
	)
		throw refuse("its description is missing or too long");
	const text = (
		await file.at(descriptorAt * BigInt(SECTOR), Number(descriptorBytes))
	)
		.toString("latin1")
		// the text ends at the first zero; what follows is not looked at by anybody, but a name there is still a name (below)
		.split("\0", 1)[0] as string;
	const early = await file.at(
		SECTOR,
		Math.min(VMDK_PARENT_PLACE, Math.max(0, file.size - SECTOR)),
	);
	if (/parentFileNameHint/i.test(text + early.toString("latin1")))
		throw refuse("it needs a parent image");
	const lines = text.split(/[\r\n]+/).map((line) => line.trim());
	const valuesOf = (key: string): string[] =>
		lines.flatMap((line) => {
			const at = line.indexOf("=");
			return at > 0 && line.slice(0, at).trim().toLowerCase() === key
				? [
						line
							.slice(at + 1)
							.trim()
							.replace(/^"(.*)"$/, "$1")
							.toLowerCase(),
					]
				: [];
		});
	const parents = valuesOf("parentcid");
	if (parents.some((cid) => cid !== "ffffffff"))
		throw refuse("it needs a parent image");
	const layouts = valuesOf("createtype");
	if (layouts.length !== 1 || !VMDK_ONE_FILE.has(layouts[0] ?? ""))
		throw refuse("this VMDK layout keeps its data in other files");
	// an extent line begins with how the extent may be used
	const extents = lines.filter((line) =>
		/^(rw|rdonly|noaccess)(\s|$)/i.test(line),
	);
	// VirtualBox writes the extent of a stream-optimized file as one that is only read
	if (
		extents.length !== 1 ||
		!/^(rw|rdonly)\s+\d+\s+sparse\s/i.test(extents[0] ?? "")
	)
		throw refuse("this VMDK refers to other files");
	return sectors * BigInt(SECTOR);
}

/** A GUID on disk as text: the first three parts are little endian. */
function guidAt(from: Buffer, at: number): string {
	const part = (start: number, length: number) =>
		Buffer.from(from.subarray(at + start, at + start + length));
	return [
		part(0, 4).reverse(),
		part(4, 2).reverse(),
		part(6, 2).reverse(),
		part(8, 2),
		part(10, 6),
	]
		.map((bytes) => bytes.toString("hex"))
		.join("-");
}
const VHDX_BAT = "2dc27766-f623-4200-9d64-115e9bfd4a08";
const VHDX_METADATA = "8b7ca206-4790-4b9a-b8fe-575f050f886e";
const VHDX_PARAMETERS = "caa16737-fa36-4d43-b3b6-33f0aa44e76b";
const VHDX_SIZE = "2fa54224-cd1b-4876-b211-5dbed83bf4b8";
const VHDX_PARENT = "a8d35f2d-b30b-454d-abf7-d3d84834ab0c";
/** The other entries of the metadata: the disk's id and its two sector sizes. */
const VHDX_KNOWN = new Set([
	VHDX_PARAMETERS,
	VHDX_SIZE,
	"beca12ab-b2e6-4523-93ef-c309e000c746",
	"8141bf1d-a96f-4709-ba47-f233a8faab5f",
	"cda348c7-445d-4471-9cc9-e9885251c556",
]);
const VHDX_TABLE = 64 * KIB;
/** What fits into a table of 64 KiB. */
const VHDX_MAX_ENTRIES = 2047;

/** CRC-32C (Castagnoli), which node's zlib does not have. */
function crc32c(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
	}
	return ~crc >>> 0;
}

async function vhdx(file: Places): Promise<bigint> {
	// The header with the higher number counts, of those whose checksum is right (as QEMU has it). A log that was not carried out would change what the tables below say.
	let current: { number: bigint; log: Buffer } | null = null;
	for (const at of [64 * KIB, 128 * KIB]) {
		const header = Buffer.from(await file.at(at, 4 * KIB));
		const checksum = header.readUInt32LE(4);
		header.writeUInt32LE(0, 4);
		if (
			header.toString("latin1", 0, 4) !== "head" ||
			crc32c(header) !== checksum
		)
			continue;
		const number = header.readBigUInt64LE(8);
		if (!current || number > current.number)
			current = { number, log: header.subarray(48, 64) };
	}
	if (!current) throw refuse("its header is broken");
	if (current.log.some((byte) => byte !== 0))
		throw refuse("it was not closed properly");

	const regions = await file.at(192 * KIB, VHDX_TABLE);
	if (!regions.equals(await file.at(256 * KIB, VHDX_TABLE)))
		throw refuse("its two region tables differ");
	if (regions.toString("latin1", 0, 4) !== "regi")
		throw refuse("its region table is broken");
	const count = regions.readUInt32LE(8);
	if (count > VHDX_MAX_ENTRIES)
		throw refuse("its region table has too many entries");
	let metadata: { at: bigint; length: number } | null = null;
	for (let n = 0; n < count; n++) {
		const at = 16 + n * 32;
		const id = guidAt(regions, at);
		if (id === VHDX_BAT) continue;
		if (id === VHDX_METADATA && !metadata)
			metadata = {
				at: regions.readBigUInt64LE(at + 16),
				length: regions.readUInt32LE(at + 24),
			};
		else if (id === VHDX_METADATA || (regions.readUInt32LE(at + 28) & 1) !== 0)
			throw refuse("its region table has an unknown entry");
	}
	if (!metadata || metadata.length < VHDX_TABLE)
		throw refuse("it has no metadata");

	const table = await file.at(metadata.at, VHDX_TABLE);
	if (table.toString("latin1", 0, 8) !== "metadata")
		throw refuse("its metadata is broken");
	const entries = table.readUInt16LE(10);
	if (entries > VHDX_MAX_ENTRIES)
		throw refuse("its metadata has too many entries");
	const found = new Map<string, Buffer>();
	for (let n = 0; n < entries; n++) {
		const at = 32 + n * 32;
		const id = guidAt(table, at);
		if (id === VHDX_PARENT) throw refuse("it needs a parent image");
		if (!VHDX_KNOWN.has(id)) {
			if ((table.readUInt32LE(at + 24) & 4) !== 0)
				throw refuse("its metadata has an unknown entry");
			continue;
		}
		if (id !== VHDX_PARAMETERS && id !== VHDX_SIZE) continue;
		const offset = table.readUInt32LE(at + 16);
		if (table.readUInt32LE(at + 20) !== 8 || found.has(id))
			throw refuse("its metadata is broken");
		if (offset < VHDX_TABLE || offset + 8 > metadata.length)
			throw refuse("its header points outside the file");
		found.set(id, await file.at(metadata.at + BigInt(offset), 8));
	}
	const parameters = found.get(VHDX_PARAMETERS);
	const size = found.get(VHDX_SIZE);
	if (!parameters || !size) throw refuse("its metadata is broken");
	if ((parameters.readUInt32LE(4) & 2) !== 0)
		throw refuse("it needs a parent image");
	return size.readBigUInt64LE(0);
}

/** 2: all space taken, 3: growing. 4 is a difference to another image. */
const VHD_ALONE = new Set([2, 3]);

async function vhd(file: Places): Promise<bigint> {
	const footers = [
		await file.at(0, SECTOR),
		await file.at(Math.max(0, file.size - SECTOR), SECTOR),
	].filter((f) => f.toString("latin1", 0, 8) === "conectix");
	const sizes = footers.map((footer) => {
		const type = footer.readUInt32BE(60);
		if (type === 4) throw refuse("it needs a parent image");
		if (!VHD_ALONE.has(type)) throw refuse(`it has the VHD type ${type}`);
		return footer.readBigUInt64BE(48);
	});
	const [size] = sizes;
	if (size === undefined || sizes.some((other) => other !== size))
		throw refuse("its start and its end differ");
	return size;
}

const READERS: Record<
	Exclude<ImageFormat, "raw">,
	(file: Places) => Promise<bigint>
> = { qcow2, vmdk, vhdx, vhd };

/**
 * Reads the head of an image that came from outside, whose name in the library is `name`: what format it has and how big its disk is.
 * Throws INVALID with a sentence for the owner when it names another file, is not what its name says, or cannot be trusted.
 */
export async function readImageHead(
	path: string,
	name: string,
	/** What was read so far (for the tests). */
	seen: { bytes: number } = { bytes: 0 },
): Promise<ImageHead> {
	const handle = await open(path, "r");
	try {
		const { size } = await handle.stat();
		if (size === 0) throw refuse("the file is empty");
		const file = new Places(handle, size, seen);
		const said = formatFromName(name);
		let content = formatFromContent(await file.start(8));
		// a VHD that takes all its space has its mark at the end only: such a file is one only when the name says so
		if (
			said === "vhd" &&
			content === null &&
			size >= SECTOR &&
			(await file.at(size - SECTOR, 8)).toString("latin1") === "conectix"
		)
			content = "vhd";
		const format = said ?? content ?? "raw";
		if (format !== (content ?? "raw"))
			throw refuse(
				`its name says ${LABEL[format]}, the content is ${content ? LABEL[content] : "something else"}`,
			);
		return {
			format,
			virtualBytes: sizeOf(
				format === "raw" ? BigInt(size) : await READERS[format](file),
			),
		};
	} finally {
		await handle.close();
	}
}

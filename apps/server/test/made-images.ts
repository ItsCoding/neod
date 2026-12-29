// Small image files for the tests, made byte by byte: valid heads, and heads that say something they must not. No tool is needed.

const KIB = 1024;
const MIB = 1024 * KIB;
const SECTOR = 512;

export interface MadeQcow2 {
	version?: number;
	sizeBytes?: number | bigint;
	backing?: string;
	backingFormat?: string;
	/** The name of an external data file, as an extension; `dataFileBit` is the feature that says there is one. */
	dataFile?: string;
	dataFileBit?: boolean;
	/** Another bit of the incompatible features. */
	feature?: bigint;
	encryption?: number;
	clusterBits?: number;
	/** The extensions are not ended. */
	endless?: boolean;
	l1Entries?: number;
	l1At?: bigint;
}

/** A qcow2 image without data. */
export function qcow2(o: MadeQcow2 = {}): Buffer {
	const version = o.version ?? 3;
	const file = Buffer.alloc(256 * KIB);
	file.writeUInt32BE(0x514649fb, 0);
	file.writeUInt32BE(version, 4);
	file.writeUInt32BE(o.clusterBits ?? 16, 20);
	file.writeBigUInt64BE(BigInt(o.sizeBytes ?? 64 * MIB), 24);
	file.writeUInt32BE(o.encryption ?? 0, 32);
	file.writeUInt32BE(o.l1Entries ?? 1, 36);
	file.writeBigUInt64BE(o.l1At ?? BigInt(192 * KIB), 40);
	file.writeBigUInt64BE(BigInt(64 * KIB), 48);
	file.writeUInt32BE(1, 56);
	let at = 72;
	if (version !== 2) {
		file.writeBigUInt64BE((o.dataFileBit ? 4n : 0n) | (o.feature ?? 0n), 72);
		file.writeUInt32BE(4, 96);
		file.writeUInt32BE(104, 100);
		at = 104;
	}
	const extension = (type: number, text: string) => {
		file.writeUInt32BE(type, at);
		file.writeUInt32BE(text.length, at + 4);
		file.write(text, at + 8, "latin1");
		at += 8 + ((text.length + 7) & ~7);
	};
	if (o.backingFormat) extension(0xe2792aca, o.backingFormat);
	if (o.dataFile) extension(0x44415441, o.dataFile);
	if (o.endless)
		for (; at < file.length; at += 8) file.writeUInt32BE(0x6803f857, at);
	if (o.backing) {
		file.writeBigUInt64BE(1024n, 8);
		file.writeUInt32BE(o.backing.length, 16);
		file.write(o.backing, 1024, "latin1");
	}
	return file;
}

export interface MadeVmdk {
	capacityBytes?: number;
	createType?: string;
	/** The extent lines of the descriptor. */
	extents?: string[];
	parentCid?: string;
	/** Further lines of the descriptor. */
	extra?: string[];
	/** Where the descriptor lies and how long it is, in sectors. */
	descriptorAt?: number | bigint;
	descriptorSectors?: number | bigint;
	version?: number;
	grain?: number;
	/** The grain directory is "at the end": the footer counts, whose capacity may be another one. */
	footer?: { capacityBytes?: number; magic?: string };
	/** Something written at a place of the file, after everything else. */
	patch?: { at: number; text: string };
}

/** A VMDK in one file (`monolithicSparse`, or `streamOptimized` with a footer). */
export function vmdk(o: MadeVmdk = {}): Buffer {
	const sectors = BigInt((o.capacityBytes ?? 8 * MIB) / SECTOR);
	const file = Buffer.alloc(256 * KIB);
	const header = (capacity: bigint, magic = "KDMV"): Buffer => {
		const h = Buffer.alloc(SECTOR);
		h.write(magic, 0, "latin1");
		h.writeUInt32LE(o.version ?? 1, 4);
		h.writeUInt32LE(3, 8);
		h.writeBigUInt64LE(capacity, 12);
		h.writeBigUInt64LE(BigInt(o.grain ?? 128), 20);
		h.writeBigUInt64LE(BigInt(o.descriptorAt ?? 1), 28);
		h.writeBigUInt64LE(BigInt(o.descriptorSectors ?? 20), 36);
		h.writeUInt32LE(512, 44);
		h.writeBigUInt64LE(21n, 48);
		h.writeBigUInt64LE(o.footer ? 0xffffffffffffffffn : 26n, 56);
		h.writeBigUInt64LE(128n, 64);
		h.write("\n \r\n", 73, "latin1");
		return h;
	};
	header(sectors).copy(file, 0);
	const text = [
		"# Disk DescriptorFile",
		"version=1",
		"CID=12345678",
		`parentCID=${o.parentCid ?? "ffffffff"}`,
		`createType="${o.createType ?? "monolithicSparse"}"`,
		"",
		"# Extent description",
		...(o.extents ?? [`RW ${sectors} SPARSE "disk.vmdk"`]),
		"",
		'ddb.adapterType = "ide"',
		...(o.extra ?? []),
		"",
	].join("\n");
	const at = Number(o.descriptorAt ?? 1) * SECTOR;
	if (at > 0 && at + text.length <= file.length) file.write(text, at, "latin1");
	if (o.footer) {
		const end = file.length - 3 * SECTOR;
		file.writeBigUInt64LE(1n, end);
		file.writeUInt32LE(3, end + 12);
		header(
			o.footer.capacityBytes === undefined
				? sectors
				: BigInt(o.footer.capacityBytes / SECTOR),
			o.footer.magic,
		).copy(file, end + SECTOR);
	}
	if (o.patch) file.write(o.patch.text, o.patch.at, "latin1");
	return file;
}

/** A GUID as Microsoft writes it to disk: the first three parts are little endian. */
export function guid(text: string): Buffer {
	const hex = text.replaceAll("-", "");
	const raw = Buffer.from(hex, "hex");
	return Buffer.concat([
		Buffer.from(raw.subarray(0, 4)).reverse(),
		Buffer.from(raw.subarray(4, 6)).reverse(),
		Buffer.from(raw.subarray(6, 8)).reverse(),
		raw.subarray(8),
	]);
}
const BAT = "2DC27766-F623-4200-9D64-115E9BFD4A08";
const METADATA = "8B7CA206-4790-4B9A-B8FE-575F050F886E";
const FILE_PARAMETERS = "CAA16737-FA36-4D43-B3B6-33F0AA44E76B";
const DISK_SIZE = "2FA54224-CD1B-4876-B211-5DBED83BF4B8";
const PARENT_LOCATOR = "A8D35F2D-B30B-454D-ABF7-D3D84834AB0C";

export interface MadeVhdx {
	sizeBytes?: number | bigint;
	hasParent?: boolean;
	/** Adds a parent locator item that names this path. */
	parent?: string;
	/** Another entry in the region table or the metadata table, marked as required. */
	unknownRegion?: boolean;
	unknownItem?: boolean;
	/** The second region table says something else. */
	differ?: boolean;
	/** The checksums of the first and of the second header are wrong. */
	badHeaders?: boolean[];
	/** The log holds writes that were not carried out. */
	log?: boolean;
	regionCount?: number;
	itemCount?: number;
	metadataAt?: bigint;
	itemOffset?: number;
}

/** CRC-32C as its definition has it, bit by bit. */
function crc32c(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let n = 0; n < 8; n++)
			crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** A VHDX with its headers, region tables and metadata; no data. */
export function vhdx(o: MadeVhdx = {}): Buffer {
	const file = Buffer.alloc(4 * MIB);
	file.write("vhdxfile", 0, "latin1");
	for (const [i, at] of [64 * KIB, 128 * KIB].entries()) {
		file.write("head", at, "latin1");
		file.writeBigUInt64LE(BigInt(i + 1), at + 8);
		if (o.log && i === 1) file.fill(7, at + 48, at + 64);
		file.writeUInt16LE(1, at + 66);
		file.writeUInt32LE(MIB, at + 68);
		file.writeBigUInt64LE(BigInt(MIB), at + 72);
		file.writeUInt32LE(crc32c(file.subarray(at, at + 4 * KIB)), at + 4);
		if (o.badHeaders?.[i]) file.writeUInt32LE(1, at + 4);
	}
	const regions: [string, bigint, number][] = [
		[BAT, BigInt(3 * MIB), MIB],
		[METADATA, o.metadataAt ?? BigInt(2 * MIB), MIB],
		...(o.unknownRegion
			? ([["11111111-2222-3333-4444-555555555555", 3145728n, MIB]] as [
					string,
					bigint,
					number,
				][])
			: []),
	];
	for (const [i, at] of [192 * KIB, 256 * KIB].entries()) {
		file.write("regi", at, "latin1");
		file.writeUInt32LE(o.regionCount ?? regions.length, at + 8);
		regions.forEach(([id, offset, length], n) => {
			const e = at + 16 + n * 32;
			guid(id).copy(file, e);
			file.writeBigUInt64LE(offset, e + 16);
			file.writeUInt32LE(length, e + 24);
			file.writeUInt32LE(1, e + 28);
		});
		if (o.differ && i === 1) file.writeUInt32LE(9, at + 16 + 24);
	}
	const table = 2 * MIB;
	const items: [string, Buffer, number][] = [];
	const parameters = Buffer.alloc(8);
	parameters.writeUInt32LE(32 * MIB, 0);
	parameters.writeUInt32LE(o.hasParent ? 2 : 0, 4);
	items.push([FILE_PARAMETERS, parameters, 4]);
	const size = Buffer.alloc(8);
	size.writeBigUInt64LE(BigInt(o.sizeBytes ?? 64 * MIB));
	items.push([DISK_SIZE, size, 6]);
	if (o.parent !== undefined)
		items.push([PARENT_LOCATOR, Buffer.from(o.parent, "utf16le"), 4]);
	if (o.unknownItem)
		items.push(["11111111-2222-3333-4444-555555555555", Buffer.alloc(8), 4]);
	file.write("metadata", table, "latin1");
	file.writeUInt16LE(o.itemCount ?? items.length, table + 10);
	let at = 64 * KIB;
	items.forEach(([id, data, flags], n) => {
		const e = table + 32 + n * 32;
		guid(id).copy(file, e);
		file.writeUInt32LE(o.itemOffset ?? at, e + 16);
		file.writeUInt32LE(data.length, e + 20);
		file.writeUInt32LE(flags, e + 24);
		data.copy(file, table + at);
		at += 4 * KIB;
	});
	return file;
}

/** A VHD: a footer at the end, and for a growing one a copy of it at the start. */
export function vhd(
	o: { type?: number; sizeBytes?: number; startType?: number } = {},
): Buffer {
	const type = o.type ?? 3;
	const footer = (kind: number): Buffer => {
		const f = Buffer.alloc(SECTOR);
		f.write("conectix", 0, "latin1");
		f.writeUInt32BE(0x00010000, 12);
		f.writeBigUInt64BE(kind === 2 ? 0xffffffffffffffffn : 512n, 16);
		f.writeBigUInt64BE(BigInt(o.sizeBytes ?? 8 * MIB), 40);
		f.writeBigUInt64BE(BigInt(o.sizeBytes ?? 8 * MIB), 48);
		f.writeUInt32BE(kind, 60);
		return f;
	};
	const file = Buffer.alloc(64 * KIB + SECTOR);
	if (type !== 2) footer(o.startType ?? type).copy(file, 0);
	footer(type).copy(file, 64 * KIB);
	return file;
}

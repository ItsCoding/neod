// A store-only ZIP writer for the folder download (docs/files-browser.md, "Folder download"). Node modules only: it is part
// of the file helper, which is also sent to machines (vm-helper.ts), so it cannot import a package.
//
// The archive is described first (`zipLayout`: every offset and the exact length are known before a byte is written, because
// nothing is compressed), then written (`writeZip`) as a stream of chunks. The size and the crc of a file are only known
// after its data, so every file has a data descriptor. ZIP64 records are written only where a size or an offset reaches
// 4 GiB, or the archive has 65 535 entries or more; `zip64At` and `zip64Entries` let a test reach those bytes with small data.
// A default import: `crc32` is missing from Node before 20.15 / 22.2, and a named import of it would not even link there.
import zlib from "node:zlib";

/** One entry of the archive. */
export interface ZipItem {
	/** The path inside the archive, UTF-8, `/` between the parts, a folder ends with `/`. */
	name: string;
	/** Bytes of data (0 for a folder). */
	size: number;
	/** Modification time, ms since the epoch. */
	mtimeMs: number;
	/** Permission bits of the file (only `0o777` is kept: an archive never makes a setuid file). */
	mode: number;
}

export interface ZipOptions {
	/** A size or an offset from here on needs ZIP64 records. Default 0xFFFFFFFF. */
	zip64At?: number;
	/** This many entries or more need the ZIP64 end record. Default 0xFFFF. */
	zip64Entries?: number;
}

/** The data of a file changed length between planning and writing, or a source gave another number of bytes than planned. */
export class ZipSizeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ZipSizeError";
	}
}

export interface ZipLayoutEntry {
	item: ZipItem;
	nameBytes: Buffer;
	isDir: boolean;
	/** The size does not fit 32 bits: ZIP64 sizes in the local header, the descriptor and the central record. */
	bigSize: boolean;
	/** The local header's offset does not fit 32 bits. */
	bigOffset: boolean;
	offset: number;
}

export interface ZipLayout {
	entries: ZipLayoutEntry[];
	cdOffset: number;
	cdSize: number;
	zip64End: boolean;
	/** The exact length of the archive in bytes. */
	total: number;
}

const U32 = 0xffffffff;
const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
/** UTF-8 names (bit 11), and for a file a data descriptor (bit 3). */
const FLAG_UTF8 = 0x0800;
const FLAG_DESCRIPTOR = 0x0008;
const VERSION_PLAIN = 20;
const VERSION_ZIP64 = 45;
const LOCAL_FIXED = 30;
const CENTRAL_FIXED = 46;
const LOCAL_ZIP64_EXTRA = 20;
const END_FIXED = 22;
const END64_FIXED = 56;
const LOCATOR64 = 20;

const isDirName = (name: string) => name.endsWith("/");

/** The layout of an archive: offsets, which entries need ZIP64, and the exact total length. Throws when a name is too long. */
export function zipLayout(
	items: readonly ZipItem[],
	options: ZipOptions = {},
): ZipLayout {
	const at = options.zip64At ?? U32;
	const entriesAt = options.zip64Entries ?? 0xffff;
	const entries: ZipLayoutEntry[] = [];
	let offset = 0;
	for (const item of items) {
		const nameBytes = Buffer.from(item.name, "utf8");
		if (nameBytes.length === 0 || nameBytes.length > 0xffff) {
			throw new ZipSizeError("An entry name is empty or too long");
		}
		const isDir = isDirName(item.name);
		if (isDir && item.size !== 0) {
			throw new ZipSizeError("A folder entry has no data");
		}
		if (!Number.isSafeInteger(item.size) || item.size < 0) {
			throw new ZipSizeError("An entry has no valid size");
		}
		const bigSize = !isDir && item.size >= at;
		const bigOffset = offset >= at;
		entries.push({ item, nameBytes, isDir, bigSize, bigOffset, offset });
		offset +=
			LOCAL_FIXED +
			nameBytes.length +
			(bigSize ? LOCAL_ZIP64_EXTRA : 0) +
			item.size +
			(isDir ? 0 : bigSize ? 24 : 16);
	}
	const cdOffset = offset;
	let cdSize = 0;
	for (const entry of entries) {
		cdSize +=
			CENTRAL_FIXED + entry.nameBytes.length + centralExtraLength(entry);
	}
	const zip64End =
		entries.length >= entriesAt || cdOffset >= at || cdSize >= at;
	const total =
		cdOffset + cdSize + (zip64End ? END64_FIXED + LOCATOR64 : 0) + END_FIXED;
	return { entries, cdOffset, cdSize, zip64End, total };
}

const centralExtraLength = (entry: ZipLayoutEntry) => {
	const data = (entry.bigSize ? 16 : 0) + (entry.bigOffset ? 8 : 0);
	return data === 0 ? 0 : 4 + data;
};

/** DOS date and time (2 s resolution, UTC), clamped to what the format holds (1980 to 2107). */
function dosStamp(mtimeMs: number): { time: number; date: number } {
	const when = new Date(
		Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : 315532800000,
	);
	let year = when.getUTCFullYear();
	if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
	if (year > 2107) year = 2107;
	return {
		time:
			(when.getUTCHours() << 11) |
			(when.getUTCMinutes() << 5) |
			(when.getUTCSeconds() >> 1),
		date:
			((year - 1980) << 9) |
			((when.getUTCMonth() + 1) << 5) |
			when.getUTCDate(),
	};
}

const TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

/** CRC-32 with a table: for a Node without `zlib.crc32` (a machine's older Node). */
export function crc32Table(data: Uint8Array, previous = 0): number {
	let c = ~previous >>> 0;
	for (let i = 0; i < data.length; i++) {
		c = (TABLE[(c ^ (data[i] as number)) & 0xff] as number) ^ (c >>> 8);
	}
	return ~c >>> 0;
}

/** CRC-32 of `data` continuing from `previous` (0 to start). `zlib.crc32` when this Node has it (22.2, 20.15), a table otherwise. */
export function crc32(data: Uint8Array, previous = 0): number {
	if (typeof zlib.crc32 === "function") return zlib.crc32(data, previous) >>> 0;
	return crc32Table(data, previous);
}

function localHeader(entry: ZipLayoutEntry): Buffer {
	const { time, date } = dosStamp(entry.item.mtimeMs);
	const head = Buffer.alloc(
		LOCAL_FIXED +
			entry.nameBytes.length +
			(entry.bigSize ? LOCAL_ZIP64_EXTRA : 0),
	);
	head.writeUInt32LE(SIG_LOCAL, 0);
	head.writeUInt16LE(entry.bigSize ? VERSION_ZIP64 : VERSION_PLAIN, 4);
	head.writeUInt16LE(entry.isDir ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DESCRIPTOR, 6);
	head.writeUInt16LE(0, 8);
	head.writeUInt16LE(time, 10);
	head.writeUInt16LE(date, 12);
	// crc and sizes follow in the data descriptor (a folder has none: zeros are right)
	head.writeUInt32LE(0, 14);
	head.writeUInt32LE(entry.bigSize ? U32 : 0, 18);
	head.writeUInt32LE(entry.bigSize ? U32 : 0, 22);
	head.writeUInt16LE(entry.nameBytes.length, 26);
	head.writeUInt16LE(entry.bigSize ? LOCAL_ZIP64_EXTRA : 0, 28);
	entry.nameBytes.copy(head, LOCAL_FIXED);
	if (entry.bigSize) {
		const extra = LOCAL_FIXED + entry.nameBytes.length;
		head.writeUInt16LE(1, extra);
		head.writeUInt16LE(16, extra + 2);
	}
	return head;
}

function descriptor(entry: ZipLayoutEntry, crc: number): Buffer {
	if (entry.bigSize) {
		const out = Buffer.alloc(24);
		out.writeUInt32LE(SIG_DESCRIPTOR, 0);
		out.writeUInt32LE(crc, 4);
		out.writeBigUInt64LE(BigInt(entry.item.size), 8);
		out.writeBigUInt64LE(BigInt(entry.item.size), 16);
		return out;
	}
	const out = Buffer.alloc(16);
	out.writeUInt32LE(SIG_DESCRIPTOR, 0);
	out.writeUInt32LE(crc, 4);
	out.writeUInt32LE(entry.item.size, 8);
	out.writeUInt32LE(entry.item.size, 12);
	return out;
}

function centralHeader(entry: ZipLayoutEntry, crc: number): Buffer {
	const { time, date } = dosStamp(entry.item.mtimeMs);
	const extraData = (entry.bigSize ? 16 : 0) + (entry.bigOffset ? 8 : 0);
	const extra = extraData === 0 ? 0 : 4 + extraData;
	const head = Buffer.alloc(CENTRAL_FIXED + entry.nameBytes.length + extra);
	const version =
		entry.bigSize || entry.bigOffset ? VERSION_ZIP64 : VERSION_PLAIN;
	head.writeUInt32LE(SIG_CENTRAL, 0);
	head.writeUInt16LE((3 << 8) | version, 4);
	head.writeUInt16LE(version, 6);
	head.writeUInt16LE(entry.isDir ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DESCRIPTOR, 8);
	head.writeUInt16LE(0, 10);
	head.writeUInt16LE(time, 12);
	head.writeUInt16LE(date, 14);
	head.writeUInt32LE(crc, 16);
	head.writeUInt32LE(entry.bigSize ? U32 : entry.item.size, 20);
	head.writeUInt32LE(entry.bigSize ? U32 : entry.item.size, 24);
	head.writeUInt16LE(entry.nameBytes.length, 28);
	head.writeUInt16LE(extra, 30);
	head.writeUInt16LE(0, 32);
	head.writeUInt16LE(0, 34);
	head.writeUInt16LE(0, 36);
	const type = entry.isDir ? 0o040000 : 0o100000;
	const perm = entry.item.mode & 0o777;
	head.writeUInt32LE(
		(((type | perm) << 16) | (entry.isDir ? 0x10 : 0)) >>> 0,
		38,
	);
	head.writeUInt32LE(entry.bigOffset ? U32 : entry.offset, 42);
	entry.nameBytes.copy(head, CENTRAL_FIXED);
	if (extra > 0) {
		let at = CENTRAL_FIXED + entry.nameBytes.length;
		head.writeUInt16LE(1, at);
		head.writeUInt16LE(extraData, at + 2);
		at += 4;
		if (entry.bigSize) {
			head.writeBigUInt64LE(BigInt(entry.item.size), at);
			head.writeBigUInt64LE(BigInt(entry.item.size), at + 8);
			at += 16;
		}
		if (entry.bigOffset) head.writeBigUInt64LE(BigInt(entry.offset), at);
	}
	return head;
}

function endRecords(layout: ZipLayout): Buffer {
	const count = layout.entries.length;
	const parts: Buffer[] = [];
	if (layout.zip64End) {
		const record = Buffer.alloc(END64_FIXED);
		record.writeUInt32LE(SIG_END64, 0);
		record.writeBigUInt64LE(44n, 4);
		record.writeUInt16LE((3 << 8) | VERSION_ZIP64, 12);
		record.writeUInt16LE(VERSION_ZIP64, 14);
		record.writeUInt32LE(0, 16);
		record.writeUInt32LE(0, 20);
		record.writeBigUInt64LE(BigInt(count), 24);
		record.writeBigUInt64LE(BigInt(count), 32);
		record.writeBigUInt64LE(BigInt(layout.cdSize), 40);
		record.writeBigUInt64LE(BigInt(layout.cdOffset), 48);
		const locator = Buffer.alloc(LOCATOR64);
		locator.writeUInt32LE(SIG_LOCATOR64, 0);
		locator.writeUInt32LE(0, 4);
		locator.writeBigUInt64LE(BigInt(layout.cdOffset + layout.cdSize), 8);
		locator.writeUInt32LE(1, 16);
		parts.push(record, locator);
	}
	const end = Buffer.alloc(END_FIXED);
	end.writeUInt32LE(SIG_END, 0);
	end.writeUInt16LE(0, 4);
	end.writeUInt16LE(0, 6);
	end.writeUInt16LE(layout.zip64End ? 0xffff : count, 8);
	end.writeUInt16LE(layout.zip64End ? 0xffff : count, 10);
	end.writeUInt32LE(layout.zip64End ? U32 : layout.cdSize, 12);
	end.writeUInt32LE(layout.zip64End ? U32 : layout.cdOffset, 16);
	end.writeUInt16LE(0, 20);
	parts.push(end);
	return Buffer.concat(parts);
}

/**
 * Writes the archive described by `items`. `open(item, index)` gives the bytes of a file, exactly `item.size` of them: more or
 * fewer ends the stream with a `ZipSizeError` (the caller closes the connection, so no short archive looks whole). The chunks
 * add up to `zipLayout(items).total` bytes.
 */
export async function* writeZip(
	items: readonly ZipItem[],
	open: (item: ZipItem, index: number) => AsyncIterable<Uint8Array>,
	options: ZipOptions = {},
): AsyncGenerator<Uint8Array> {
	const layout = zipLayout(items, options);
	const crcs: number[] = [];
	for (let index = 0; index < layout.entries.length; index++) {
		const entry = layout.entries[index] as ZipLayoutEntry;
		yield localHeader(entry);
		if (entry.isDir) {
			crcs.push(0);
			continue;
		}
		let crc = 0;
		let got = 0;
		for await (const chunk of open(entry.item, index)) {
			got += chunk.length;
			if (got > entry.item.size) {
				throw new ZipSizeError("A file grew while the archive was written");
			}
			crc = crc32(chunk, crc);
			yield chunk;
		}
		if (got !== entry.item.size) {
			throw new ZipSizeError("A file shrank while the archive was written");
		}
		crcs.push(crc);
		yield descriptor(entry, crc);
	}
	for (let index = 0; index < layout.entries.length; index++) {
		yield centralHeader(
			layout.entries[index] as ZipLayoutEntry,
			crcs[index] as number,
		);
	}
	yield endRecords(layout);
}

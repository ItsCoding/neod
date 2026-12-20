// A small, independent ZIP reader for tests: it reads the central directory like unzip does and checks every local header,
// size and crc against it. It does not share code with zip.ts except the crc function, which is checked against zlib.
import { deflateRawSync, crc32 as zlibCrc32 } from "node:zlib";
import { crc32 } from "./zip.js";

export interface ReadEntry {
	name: string;
	isDir: boolean;
	size: number;
	crc: number;
	mode: number;
	data: Buffer;
	zip64: boolean;
}

/** Reads a whole archive; throws a descriptive error for anything that unzip would reject. */
export function readZip(zip: Buffer): ReadEntry[] {
	const endAt = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	if (endAt < 0) throw new Error("no end of central directory record");
	let count = zip.readUInt16LE(endAt + 10);
	let cdSize = zip.readUInt32LE(endAt + 12);
	let cdOffset = zip.readUInt32LE(endAt + 16);
	if (zip.readUInt16LE(endAt + 20) !== 0)
		throw new Error("comment not expected");
	if (endAt + 22 !== zip.length) throw new Error("bytes after the end record");
	let end64 = false;
	if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		end64 = true;
		const locator = endAt - 20;
		if (zip.readUInt32LE(locator) !== 0x07064b50)
			throw new Error("no zip64 locator");
		const at = Number(zip.readBigUInt64LE(locator + 8));
		if (zip.readUInt32LE(at) !== 0x06064b50)
			throw new Error("no zip64 end record");
		if (at + 56 !== locator)
			throw new Error("zip64 end record is not before the locator");
		count = Number(zip.readBigUInt64LE(at + 32));
		cdSize = Number(zip.readBigUInt64LE(at + 40));
		cdOffset = Number(zip.readBigUInt64LE(at + 48));
	}
	if (cdOffset + cdSize + (end64 ? 76 : 0) !== endAt) {
		throw new Error("central directory is not where the end record says");
	}
	const entries: ReadEntry[] = [];
	let at = cdOffset;
	for (let i = 0; i < count; i++) {
		if (zip.readUInt32LE(at) !== 0x02014b50)
			throw new Error("bad central header");
		const flags = zip.readUInt16LE(at + 8);
		if ((flags & 0x0800) === 0) throw new Error("names are not flagged UTF-8");
		if (zip.readUInt16LE(at + 10) !== 0) throw new Error("not stored");
		const crc = zip.readUInt32LE(at + 16);
		let csize = zip.readUInt32LE(at + 20);
		let usize = zip.readUInt32LE(at + 24);
		const nlen = zip.readUInt16LE(at + 28);
		const elen = zip.readUInt16LE(at + 30);
		const external = zip.readUInt32LE(at + 38);
		let offset = zip.readUInt32LE(at + 42);
		const name = zip.subarray(at + 46, at + 46 + nlen).toString("utf8");
		let zip64 = false;
		let extra = at + 46 + nlen;
		const extraEnd = extra + elen;
		while (extra < extraEnd) {
			const id = zip.readUInt16LE(extra);
			const length = zip.readUInt16LE(extra + 2);
			if (id === 1) {
				zip64 = true;
				let p = extra + 4;
				if (usize === 0xffffffff) {
					usize = Number(zip.readBigUInt64LE(p));
					p += 8;
				}
				if (csize === 0xffffffff) {
					csize = Number(zip.readBigUInt64LE(p));
					p += 8;
				}
				if (offset === 0xffffffff) offset = Number(zip.readBigUInt64LE(p));
			}
			extra += 4 + length;
		}
		if (csize !== usize) throw new Error("stored sizes differ");
		const isDir = name.endsWith("/");
		// the local header
		if (zip.readUInt32LE(offset) !== 0x04034b50)
			throw new Error("bad local header");
		if (zip.readUInt16LE(offset + 6) !== flags) throw new Error("flags differ");
		const lname = zip.readUInt16LE(offset + 26);
		const lextra = zip.readUInt16LE(offset + 28);
		if (
			zip.subarray(offset + 30, offset + 30 + lname).toString("utf8") !== name
		) {
			throw new Error("local name differs");
		}
		const dataAt = offset + 30 + lname + lextra;
		const data = zip.subarray(dataAt, dataAt + usize);
		if (!isDir) {
			if (zlibCrc32(data) >>> 0 !== crc)
				throw new Error(`crc of ${name} is wrong`);
			const descriptorAt = dataAt + usize;
			if (zip.readUInt32LE(descriptorAt) !== 0x08074b50)
				throw new Error("no descriptor");
			if (zip.readUInt32LE(descriptorAt + 4) !== crc)
				throw new Error("descriptor crc differs");
			const big = lextra > 0;
			const dsize = big
				? Number(zip.readBigUInt64LE(descriptorAt + 8))
				: zip.readUInt32LE(descriptorAt + 8);
			if (dsize !== usize) throw new Error("descriptor size differs");
		}
		entries.push({
			name,
			isDir,
			size: usize,
			crc,
			mode: (external >>> 16) & 0o7777,
			data: Buffer.from(data),
			zip64,
		});
		at = extraEnd + zip.readUInt16LE(at + 32);
	}
	if (at !== cdOffset + cdSize)
		throw new Error("central directory length differs");
	return entries;
}

export interface BuildZipEntry {
	name: string;
	data?: Buffer;
	/** The Unix mode with the file type bits (default 0o100644, a folder 0o040755). */
	mode?: number;
	/** 0 stores, 8 deflates (default 0). */
	method?: 0 | 8;
	/** The uncompressed size written to both headers instead of the real one. */
	declaredSize?: number;
	/** General purpose flags (default 0x0800, names are UTF-8). */
	flags?: number;
	/** The host system in "version made by" (default 3, Unix). */
	madeBy?: number;
	/** The name bytes instead of `name` (to craft names that are not UTF-8). */
	rawName?: Buffer;
}

/**
 * Builds an archive for tests, hostile ones included. Local headers carry the real crc and sizes (no data descriptors).
 * `zip64` writes the sizes and the offset of every central record in a ZIP64 extra field and the ZIP64 end records;
 * `extraBeforeEocd` is put between the central directory and the end records.
 */
export function buildZip(
	entries: BuildZipEntry[],
	opts: { zip64?: boolean; extraBeforeEocd?: Buffer } = {},
): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const nameBytes = entry.rawName ?? Buffer.from(entry.name, "utf8");
		const data = entry.data ?? Buffer.alloc(0);
		const method = entry.method ?? 0;
		const payload = method === 8 ? deflateRawSync(data) : data;
		const crc = crc32(data);
		const usize = entry.declaredSize ?? data.length;
		const flags = entry.flags ?? 0x0800;
		const madeBy = entry.madeBy ?? 3;
		const mode = entry.mode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644);
		const local = Buffer.alloc(30 + nameBytes.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0x21, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(payload.length, 18);
		local.writeUInt32LE(usize, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		local.writeUInt16LE(0, 28);
		nameBytes.copy(local, 30);
		const extra = Buffer.alloc(opts.zip64 ? 28 : 0);
		if (opts.zip64) {
			extra.writeUInt16LE(1, 0);
			extra.writeUInt16LE(24, 2);
			extra.writeBigUInt64LE(BigInt(usize), 4);
			extra.writeBigUInt64LE(BigInt(payload.length), 12);
			extra.writeBigUInt64LE(BigInt(offset), 20);
		}
		const central = Buffer.alloc(46 + nameBytes.length + extra.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE((madeBy << 8) | (opts.zip64 ? 45 : 20), 4);
		central.writeUInt16LE(opts.zip64 ? 45 : 20, 6);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0x21, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(opts.zip64 ? 0xffffffff : payload.length, 20);
		central.writeUInt32LE(opts.zip64 ? 0xffffffff : usize, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt16LE(extra.length, 30);
		central.writeUInt32LE(madeBy === 3 ? (mode << 16) >>> 0 : 0, 38);
		central.writeUInt32LE(opts.zip64 ? 0xffffffff : offset, 42);
		nameBytes.copy(central, 46);
		extra.copy(central, 46 + nameBytes.length);
		locals.push(local, payload);
		centrals.push(central);
		offset += local.length + payload.length;
	}
	const cdOffset = offset;
	const cd = Buffer.concat(centrals);
	const stray = opts.extraBeforeEocd ?? Buffer.alloc(0);
	const tail: Buffer[] = [];
	if (opts.zip64) {
		const record = Buffer.alloc(56);
		record.writeUInt32LE(0x06064b50, 0);
		record.writeBigUInt64LE(44n, 4);
		record.writeUInt16LE((3 << 8) | 45, 12);
		record.writeUInt16LE(45, 14);
		record.writeBigUInt64LE(BigInt(entries.length), 24);
		record.writeBigUInt64LE(BigInt(entries.length), 32);
		record.writeBigUInt64LE(BigInt(cd.length), 40);
		record.writeBigUInt64LE(BigInt(cdOffset), 48);
		const locator = Buffer.alloc(20);
		locator.writeUInt32LE(0x07064b50, 0);
		locator.writeBigUInt64LE(BigInt(cdOffset + cd.length + stray.length), 8);
		locator.writeUInt32LE(1, 16);
		tail.push(record, locator);
	}
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(opts.zip64 ? 0xffff : entries.length, 8);
	end.writeUInt16LE(opts.zip64 ? 0xffff : entries.length, 10);
	end.writeUInt32LE(opts.zip64 ? 0xffffffff : cd.length, 12);
	end.writeUInt32LE(opts.zip64 ? 0xffffffff : cdOffset, 16);
	tail.push(end);
	return Buffer.concat([...locals, cd, stray, ...tail]);
}

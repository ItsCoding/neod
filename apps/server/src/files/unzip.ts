// A ZIP reader for the extract op (docs/files-browser.md, "Zip extraction"). Node modules only: it is part of the file
// helper, which is also sent to machines (vm-helper.ts), so it cannot import a package.
//
// `readCentralDirectory` reads and checks the whole central directory (and every local header against it) before the
// caller writes a byte; `entryStream` then streams one entry's bytes, checking size and CRC as they pass. An archive is
// untrusted input: nothing here trusts a size, an offset or a name until it has been checked.
import type { FileHandle } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import zlib from "node:zlib";
import { crc32 } from "./zip.js";

export interface UnzipEntry {
	/** Normalised, `/` separated, no trailing `/`. A `badname` entry has a lossy decode here, for the list only. */
	name: string;
	kind: "file" | "dir" | "link" | "special" | "badname";
	/** Declared uncompressed size. */
	size: number;
	compressedSize: number;
	method: 0 | 8;
	crc: number;
	/** The Unix mode of the external attributes (0 when the archive has none). */
	mode: number;
	/** A file whose Unix mode has any execute bit. */
	executable: boolean;
	localOffset: number;
	/** Number of path segments. */
	depth: number;
	/** Under `__MACOSX/`. */
	macosMetadata: boolean;
}

export interface UnzipLimits {
	maxEntries: number;
	maxBytes: number;
	maxDepth: number;
	ratioMax: number;
	ratioFloorBytes: number;
}

export class UnzipError extends Error {
	readonly code: "INVALID" | "TOO_LARGE";

	constructor(code: "INVALID" | "TOO_LARGE", message: string) {
		super(message);
		this.code = code;
		this.name = "UnzipError";
	}
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const U32 = 0xffffffff;
const U16 = 0xffff;
const END_FIXED = 22;
const END64_FIXED = 56;
const LOCATOR64 = 20;
const CENTRAL_FIXED = 46;
const LOCAL_FIXED = 30;
/** Bits 0 (encrypted), 6 (strong encryption) and 13 (masked headers). */
const FLAG_ENCRYPTED = 0x0001 | 0x0040 | 0x2000;
const FLAG_UTF8 = 0x0800;
const FLAG_DESCRIPTOR = 0x0008;
/** The most a central record may take on average: bounds the memory a hostile directory can ask for. */
/** What the central directory may take per entry: 46 fixed bytes, a name of up to 4096 and some extra data (M-3: was 8 KiB). */
const CD_BYTES_PER_ENTRY = 2048;
const MAX_PATH_BYTES = 4096;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const DRIVE = /^[A-Za-z]:/;
const CHUNK = 64 * 1024;

const invalid = (message: string) => new UnzipError("INVALID", message);

/** Reads exactly `length` bytes at `position`; a short file is an invalid archive. */
async function readAt(
	handle: FileHandle,
	position: number,
	length: number,
): Promise<Buffer> {
	const out = Buffer.alloc(length);
	let got = 0;
	while (got < length) {
		const { bytesRead } = await handle.read(
			out,
			got,
			length - got,
			position + got,
		);
		if (bytesRead === 0) throw invalid("The archive is cut short");
		got += bytesRead;
	}
	return out;
}

function safeNumber(value: bigint): number {
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw invalid("A size or offset in the archive is too large");
	}
	return Number(value);
}

/** Name and kind-of-folder of an entry name; throws `UnzipError` for the names the whole archive is refused for. */
function normalise(raw: string): { name: string; dir: boolean } {
	if (CONTROL.test(raw)) throw invalid("An entry name has control characters");
	const slashed = raw.replaceAll("\\", "/");
	if (slashed.startsWith("/") || DRIVE.test(slashed)) {
		throw invalid("An entry name is an absolute path");
	}
	const parts: string[] = [];
	for (const part of slashed.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") throw invalid("An entry name leaves the folder");
		if (Buffer.byteLength(part) > 255) {
			throw invalid("An entry name has a part longer than 255 bytes");
		}
		parts.push(part);
	}
	if (parts.length === 0) throw invalid("An entry has an empty name");
	const name = parts.join("/");
	if (Buffer.byteLength(name) > MAX_PATH_BYTES) {
		throw invalid("An entry name is too long");
	}
	return { name, dir: slashed.endsWith("/") };
}

/** `\` becomes `/`, a leading `./`, repeated `/` and `.` parts are dropped, a trailing `/` is removed. */
export function normaliseEntryName(raw: string): string {
	return normalise(raw).name;
}

interface Directory {
	count: number;
	size: number;
	offset: number;
}

/** The end record (and the ZIP64 records when it points to them): where the central directory is. */
async function locateDirectory(
	handle: FileHandle,
	fileSize: number,
): Promise<Directory> {
	if (fileSize < END_FIXED) throw invalid("Not a zip archive");
	const tailLength = Math.min(fileSize, U16 + END_FIXED);
	const tailStart = fileSize - tailLength;
	const tail = await readAt(handle, tailStart, tailLength);
	let at = -1;
	for (let i = tailLength - END_FIXED; i >= 0; i--) {
		if (tail.readUInt32LE(i) !== SIG_END) continue;
		// the comment must run exactly to the end of the file, so a record planted in a comment is not taken
		if (i + END_FIXED + tail.readUInt16LE(i + 20) === tailLength) {
			at = i;
			break;
		}
	}
	if (at < 0) throw invalid("Not a zip archive: no end record");
	if (tail.readUInt16LE(at + 4) !== 0 || tail.readUInt16LE(at + 6) !== 0) {
		throw invalid("Archives in several parts are not supported");
	}
	let count = tail.readUInt16LE(at + 10);
	let size = tail.readUInt32LE(at + 12);
	let offset = tail.readUInt32LE(at + 16);
	const saturated = count === U16 || size === U32 || offset === U32;
	const endAt = tailStart + at;
	if (saturated) {
		const locatorAt = endAt - LOCATOR64;
		if (locatorAt < 0) throw invalid("The ZIP64 records are missing");
		const locator = await readAt(handle, locatorAt, LOCATOR64);
		if (locator.readUInt32LE(0) !== SIG_LOCATOR64) {
			throw invalid("The ZIP64 records are missing");
		}
		const recordAt = safeNumber(locator.readBigUInt64LE(8));
		if (recordAt + END64_FIXED > locatorAt) {
			throw invalid("The ZIP64 end record is out of place");
		}
		const record = await readAt(handle, recordAt, END64_FIXED);
		if (record.readUInt32LE(0) !== SIG_END64) {
			throw invalid("The ZIP64 end record is missing");
		}
		count = safeNumber(record.readBigUInt64LE(32));
		size = safeNumber(record.readBigUInt64LE(40));
		offset = safeNumber(record.readBigUInt64LE(48));
	}
	if (offset + size > endAt) {
		throw invalid("The central directory is outside the archive");
	}
	return { count, size, offset };
}

interface CentralRecord {
	flags: number;
	method: number;
	crc: number;
	compressedSize: number;
	size: number;
	localOffset: number;
	rawName: Buffer;
	madeBy: number;
	external: number;
}

/** ZIP64 extended information of a header: the values that are 0xFFFFFFFF in the fixed part, in this order. */
function zip64Values(
	extra: Buffer,
	wanted: { size: boolean; compressed: boolean; offset: boolean },
): { size?: number; compressed?: number; offset?: number } {
	let at = 0;
	while (at + 4 <= extra.length) {
		const id = extra.readUInt16LE(at);
		const length = extra.readUInt16LE(at + 2);
		const end = at + 4 + length;
		if (end > extra.length) throw invalid("An extra field is cut short");
		if (id === 1) {
			let p = at + 4;
			const out: { size?: number; compressed?: number; offset?: number } = {};
			const take = () => {
				if (p + 8 > end) throw invalid("The ZIP64 field is too short");
				const value = safeNumber(extra.readBigUInt64LE(p));
				p += 8;
				return value;
			};
			if (wanted.size) out.size = take();
			if (wanted.compressed) out.compressed = take();
			if (wanted.offset) out.offset = take();
			return out;
		}
		at = end;
	}
	if (wanted.size || wanted.compressed || wanted.offset) {
		throw invalid("The ZIP64 field is missing");
	}
	return {};
}

function parseRecords(cd: Buffer, count: number): CentralRecord[] {
	const records: CentralRecord[] = [];
	let at = 0;
	for (let i = 0; i < count; i++) {
		if (at + CENTRAL_FIXED > cd.length)
			throw invalid("The directory is cut short");
		if (cd.readUInt32LE(at) !== SIG_CENTRAL) {
			throw invalid("A directory record is damaged");
		}
		const nameLength = cd.readUInt16LE(at + 28);
		const extraLength = cd.readUInt16LE(at + 30);
		const commentLength = cd.readUInt16LE(at + 32);
		const end = at + CENTRAL_FIXED + nameLength + extraLength + commentLength;
		if (end > cd.length) throw invalid("The directory is cut short");
		let compressedSize = cd.readUInt32LE(at + 20);
		let size = cd.readUInt32LE(at + 24);
		let localOffset = cd.readUInt32LE(at + 42);
		if (compressedSize === U32 || size === U32 || localOffset === U32) {
			const extra = cd.subarray(
				at + CENTRAL_FIXED + nameLength,
				at + CENTRAL_FIXED + nameLength + extraLength,
			);
			const big = zip64Values(extra, {
				size: size === U32,
				compressed: compressedSize === U32,
				offset: localOffset === U32,
			});
			size = big.size ?? size;
			compressedSize = big.compressed ?? compressedSize;
			localOffset = big.offset ?? localOffset;
		}
		records.push({
			flags: cd.readUInt16LE(at + 8),
			method: cd.readUInt16LE(at + 10),
			crc: cd.readUInt32LE(at + 16),
			compressedSize,
			size,
			localOffset,
			rawName: Buffer.from(
				cd.subarray(at + CENTRAL_FIXED, at + CENTRAL_FIXED + nameLength),
			),
			madeBy: cd.readUInt16LE(at + 4) >> 8,
			external: cd.readUInt32LE(at + 38),
		});
		at = end;
	}
	if (at !== cd.length) throw invalid("The directory has bytes left over");
	return records;
}

/** The name as text, or null when it is not a name we take (see the owner decision in the plan: ASCII or flagged UTF-8). */
function decodeName(raw: Buffer, flags: number): string | null {
	if ((flags & FLAG_UTF8) !== 0) {
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(raw);
		} catch {
			return null;
		}
	}
	for (const byte of raw) if (byte >= 0x80) return null;
	return raw.toString("latin1");
}

const S_IFMT = 0o170000;

function kindOfMode(mode: number, dirByName: boolean): UnzipEntry["kind"] {
	switch (mode & S_IFMT) {
		case 0o120000:
			return "link";
		case 0o020000:
		case 0o060000:
		case 0o010000:
		case 0o140000:
			return "special";
		case 0o040000:
			return "dir";
		default:
			return dirByName ? "dir" : "file";
	}
}

/** Checks a local header against its central record: name, method, flags and, without a data descriptor, crc and sizes. */
async function checkLocal(
	handle: FileHandle,
	record: CentralRecord,
	dataLimit: number,
): Promise<void> {
	const head = await readAt(handle, record.localOffset, LOCAL_FIXED);
	if (head.readUInt32LE(0) !== SIG_LOCAL)
		throw invalid("A local header is damaged");
	const flags = head.readUInt16LE(6);
	if ((flags & FLAG_ENCRYPTED) !== 0)
		throw invalid("Encrypted entries are not supported");
	if (head.readUInt16LE(8) !== record.method) {
		throw invalid("A local header disagrees with the directory");
	}
	const nameLength = head.readUInt16LE(26);
	const extraLength = head.readUInt16LE(28);
	const rest = await readAt(
		handle,
		record.localOffset + LOCAL_FIXED,
		nameLength + extraLength,
	);
	if (!rest.subarray(0, nameLength).equals(record.rawName)) {
		throw invalid("A local header has another name than the directory");
	}
	if ((flags & FLAG_DESCRIPTOR) === 0) {
		let compressed = head.readUInt32LE(18);
		let size = head.readUInt32LE(22);
		if (compressed === U32 || size === U32) {
			const big = zip64Values(rest.subarray(nameLength), {
				size: size === U32,
				compressed: compressed === U32,
				offset: false,
			});
			size = big.size ?? size;
			compressed = big.compressed ?? compressed;
		}
		if (
			head.readUInt32LE(14) !== record.crc ||
			compressed !== record.compressedSize ||
			size !== record.size
		) {
			throw invalid("A local header disagrees with the directory");
		}
	}
	const dataEnd =
		record.localOffset +
		LOCAL_FIXED +
		nameLength +
		extraLength +
		record.compressedSize;
	if (dataEnd > dataLimit)
		throw invalid("An entry's data reaches into the directory");
}

/**
 * Reads and validates the central directory. Refuses the whole archive (`UnzipError`) for a damaged structure, an
 * unsupported method, encryption, a name that is absolute or leaves the folder, duplicates, a file that is also a folder,
 * too many entries or bytes and a compression bomb. A name that is not ASCII and not flagged UTF-8 (or does not decode)
 * does not refuse: the entry has the kind `badname` and the caller skips it.
 */
export async function readCentralDirectory(
	handle: FileHandle,
	fileSize: number,
	limits: UnzipLimits,
): Promise<UnzipEntry[]> {
	const dir = await locateDirectory(handle, fileSize);
	if (dir.count > limits.maxEntries) {
		throw new UnzipError("TOO_LARGE", "The archive has too many entries");
	}
	if (dir.size > limits.maxEntries * CD_BYTES_PER_ENTRY + 65536) {
		throw new UnzipError("TOO_LARGE", "The archive's directory is too large");
	}
	if (dir.count * CENTRAL_FIXED > dir.size) {
		throw invalid("The directory is shorter than its entries");
	}
	const records = parseRecords(
		await readAt(handle, dir.offset, dir.size),
		dir.count,
	);
	const entries: UnzipEntry[] = [];
	const byName = new Map<string, UnzipEntry>();
	let totalBytes = 0;
	for (const record of records) {
		if ((record.flags & FLAG_ENCRYPTED) !== 0) {
			throw invalid("Encrypted entries are not supported");
		}
		if (record.method !== 0 && record.method !== 8) {
			throw invalid("An entry uses a compression method that is not supported");
		}
		if (record.method === 0 && record.compressedSize !== record.size) {
			throw invalid("A stored entry has two sizes");
		}
		const mode = record.madeBy === 3 ? (record.external >>> 16) & 0o177777 : 0;
		const text = decodeName(record.rawName, record.flags);
		let entry: UnzipEntry;
		if (text === null) {
			entry = {
				name: record.rawName.toString("utf8"),
				kind: "badname",
				size: record.size,
				compressedSize: record.compressedSize,
				method: record.method,
				crc: record.crc,
				mode,
				executable: false,
				localOffset: record.localOffset,
				depth: 0,
				macosMetadata: false,
			};
		} else {
			const { name, dir: dirByName } = normalise(text);
			const depth = name.split("/").length;
			if (depth > limits.maxDepth)
				throw invalid("An entry is nested too deeply");
			const kind = kindOfMode(mode, dirByName);
			entry = {
				name,
				kind,
				size: record.size,
				compressedSize: record.compressedSize,
				method: record.method,
				crc: record.crc,
				mode,
				executable: kind === "file" && (mode & 0o111) !== 0,
				localOffset: record.localOffset,
				depth,
				macosMetadata: name === "__MACOSX" || name.startsWith("__MACOSX/"),
			};
			if (byName.has(name))
				throw invalid("The archive has two entries of one name");
			byName.set(name, entry);
		}
		if (entry.kind !== "dir") {
			totalBytes += entry.size;
			if (totalBytes > limits.maxBytes) {
				throw new UnzipError("TOO_LARGE", "The archive holds too many bytes");
			}
			if (
				entry.size > limits.ratioFloorBytes &&
				entry.size / Math.max(entry.compressedSize, 1) > limits.ratioMax
			) {
				throw new UnzipError("TOO_LARGE", "An entry is packed far too tightly");
			}
		}
		entries.push(entry);
	}
	// a file, link or device may not also be the folder of another entry
	for (const entry of byName.values()) {
		let slash = entry.name.indexOf("/");
		while (slash > 0) {
			const parent = byName.get(entry.name.slice(0, slash));
			if (parent && parent.kind !== "dir") {
				throw invalid("An entry is both a file and a folder");
			}
			slash = entry.name.indexOf("/", slash + 1);
		}
	}
	for (let i = 0; i < records.length; i++) {
		await checkLocal(handle, records[i] as CentralRecord, dir.offset);
	}
	return entries;
}

/** Counts the bytes, stops at the declared size, and checks the CRC at the end. */
class Checker extends Transform {
	private count = 0;
	private crc = 0;

	private readonly entry: UnzipEntry;

	constructor(entry: UnzipEntry) {
		super();
		this.entry = entry;
	}

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (error?: Error | null, data?: Buffer) => void,
	): void {
		this.count += chunk.length;
		if (this.count > this.entry.size) {
			done(new UnzipError("TOO_LARGE", "An entry is larger than it says"));
			return;
		}
		this.crc = crc32(chunk, this.crc);
		done(null, chunk);
	}

	override _flush(done: (error?: Error | null) => void): void {
		if (this.count !== this.entry.size) {
			done(invalid("An entry is shorter than it says"));
		} else if (this.crc !== this.entry.crc) {
			done(invalid("An entry's checksum does not match"));
		} else {
			done();
		}
	}
}

/**
 * The bytes of one entry (stored or inflated). The stream fails with `UnzipError` the moment the output passes the
 * declared size, and at the end when the size or the CRC is wrong; a reader must treat the file it wrote as bad then.
 */
export function entryStream(handle: FileHandle, entry: UnzipEntry): Readable {
	async function* chunks(): AsyncGenerator<Buffer> {
		const head = await readAt(handle, entry.localOffset, LOCAL_FIXED);
		if (head.readUInt32LE(0) !== SIG_LOCAL)
			throw invalid("A local header is damaged");
		let position =
			entry.localOffset +
			LOCAL_FIXED +
			head.readUInt16LE(26) +
			head.readUInt16LE(28);
		let left = entry.compressedSize;
		while (left > 0) {
			const piece = await readAt(handle, position, Math.min(left, CHUNK));
			position += piece.length;
			left -= piece.length;
			yield piece;
		}
	}
	const source = Readable.from(chunks(), { objectMode: false });
	const checker = new Checker(entry);
	const parts: Readable[] = [source];
	let last: Readable = source;
	if (entry.method === 8) {
		const inflate = zlib.createInflateRaw();
		parts.push(inflate);
		inflate.on("error", (error) => {
			checker.destroy(
				error instanceof UnzipError
					? error
					: invalid("An entry's data is damaged"),
			);
		});
		source.pipe(inflate);
		last = inflate;
	}
	source.on("error", (error) => checker.destroy(error));
	last.pipe(checker);
	checker.on("close", () => {
		for (const part of parts) part.destroy();
	});
	return checker;
}

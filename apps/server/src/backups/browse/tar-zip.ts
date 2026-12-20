import { crc32 } from "node:zlib";

// A selection of several files and folders is one zip, and `restic dump` makes one archive of one path only. So each picked path is
// dumped on its own (a folder as a tar stream) and this turns them into one zip while they stream: nothing is written to disk, a
// slow client pauses the dump (the generators only pull when the response drains), and a file or the whole zip may be larger than
// 4 GiB (every entry is written with the ZIP64 fields).

// ---- tar reader ----

export interface TarEntry {
	/** The name in the archive, `/`-separated, without a leading slash. */
	name: string;
	type: "file" | "dir" | "other";
	size: number;
	mtime: number | null;
	mode: number;
	/** The file's bytes. Must be read to the end (or not at all) before the next entry is asked for. */
	body: AsyncGenerator<Buffer>;
}

class Reader {
	private buf: Buffer = Buffer.alloc(0);
	private ended = false;
	private readonly it: AsyncIterator<Buffer>;
	constructor(source: AsyncIterable<Buffer>) {
		this.it = source[Symbol.asyncIterator]();
	}
	private async more(): Promise<boolean> {
		if (this.ended) return false;
		const next = await this.it.next();
		if (next.done) {
			this.ended = true;
			return false;
		}
		this.buf = this.buf.length
			? Buffer.concat([this.buf, next.value])
			: next.value;
		return true;
	}
	/** Exactly `n` bytes, or fewer at the end of the input. */
	async take(n: number): Promise<Buffer> {
		while (this.buf.length < n && (await this.more()));
		const out = this.buf.subarray(0, n);
		this.buf = this.buf.subarray(out.length);
		return out;
	}
	/** Up to `max` bytes that are there (at least one unless the input ended). */
	async some(max: number): Promise<Buffer> {
		if (this.buf.length === 0) await this.more();
		const out = this.buf.subarray(0, max);
		this.buf = this.buf.subarray(out.length);
		return out;
	}
	async skip(n: number): Promise<void> {
		let left = n;
		while (left > 0) {
			const got = await this.some(left);
			if (got.length === 0) throw new Error("the archive ends too early");
			left -= got.length;
		}
	}
	async drain(): Promise<void> {
		while (!this.ended) {
			this.buf = Buffer.alloc(0);
			await this.more();
		}
		this.buf = Buffer.alloc(0);
	}
}

const text = (b: Buffer, from: number, len: number): string => {
	const slice = b.subarray(from, from + len);
	const nul = slice.indexOf(0);
	return slice.subarray(0, nul < 0 ? slice.length : nul).toString("utf8");
};

/** A tar number: octal text, or base-256 when the top bit of the first byte is set (what a writer uses for sizes beyond 8 GiB). */
function tarNumber(b: Buffer, from: number, len: number): number {
	const slice = b.subarray(from, from + len);
	if ((slice[0] ?? 0) & 0x80) {
		let n = (slice[0] ?? 0) & 0x7f;
		for (let i = 1; i < slice.length; i++) n = n * 256 + (slice[i] ?? 0);
		return n;
	}
	const s = text(b, from, len).trim();
	return s === "" ? 0 : Number.parseInt(s, 8);
}

/** The `key=value` records of a PAX header. */
function paxRecords(body: Buffer): Record<string, string> {
	const out: Record<string, string> = {};
	let at = 0;
	while (at < body.length) {
		const space = body.indexOf(0x20, at);
		if (space < 0) break;
		const len = Number.parseInt(body.subarray(at, space).toString(), 10);
		if (!Number.isFinite(len) || len <= 0 || at + len > body.length) break;
		const rec = body.subarray(space + 1, at + len - 1).toString("utf8");
		const eq = rec.indexOf("=");
		if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
		at += len;
	}
	return out;
}

const pad = (n: number): number => (512 - (n % 512)) % 512;

/** The entries of a tar stream, one after the other (ustar, PAX and GNU long names). */
export async function* tarEntries(
	source: AsyncIterable<Buffer>,
): AsyncGenerator<TarEntry> {
	const r = new Reader(source);
	let pax: Record<string, string> = {};
	let longName: string | null = null;
	for (;;) {
		const head = await r.take(512);
		if (head.length < 512 || head.every((x) => x === 0)) break;
		const flag = String.fromCharCode(head[156] ?? 48);
		let size = tarNumber(head, 124, 12);
		if (flag === "x" || flag === "g" || flag === "L") {
			if (size > 1_000_000)
				throw new Error("the archive has a header too long");
			const body = await r.take(size);
			await r.skip(pad(size));
			if (flag === "x") pax = paxRecords(body);
			else if (flag === "L") longName = text(body, 0, body.length);
			continue;
		}
		const isUstar = text(head, 257, 5) === "ustar";
		const prefix = isUstar ? text(head, 345, 155) : "";
		let name = text(head, 0, 100);
		if (prefix) name = `${prefix}/${name}`;
		if (pax.path) name = pax.path;
		else if (longName !== null) name = longName;
		if (pax.size) size = Number(pax.size);
		const mtime = Number(pax.mtime ?? tarNumber(head, 136, 12));
		pax = {};
		longName = null;
		const type: TarEntry["type"] =
			flag === "0" || flag === "\0" || flag === "7"
				? "file"
				: flag === "5"
					? "dir"
					: "other";
		const state = { left: size };
		const entry: TarEntry = {
			name: name.replace(/^\/+/, "").replace(/\/+$/, ""),
			type,
			size: type === "file" ? size : 0,
			mtime: Number.isFinite(mtime) && mtime > 0 ? mtime * 1000 : null,
			mode: tarNumber(head, 100, 8),
			body: (async function* () {
				if (type !== "file") return;
				while (state.left > 0) {
					const got = await r.some(Math.min(state.left, 1 << 20));
					if (got.length === 0) throw new Error("the archive ends too early");
					state.left -= got.length;
					yield got;
				}
			})(),
		};
		yield entry;
		// whatever the consumer did not read, and the padding up to the next header
		await entry.body.return(undefined);
		await r.skip(state.left);
		await r.skip(pad(size));
	}
	await r.drain();
}

// ---- zip writer ----

const u16 = (n: number): Buffer => {
	const b = Buffer.alloc(2);
	b.writeUInt16LE(n);
	return b;
};
const u32 = (n: number): Buffer => {
	const b = Buffer.alloc(4);
	b.writeUInt32LE(n);
	return b;
};
const u64 = (n: number): Buffer => {
	const b = Buffer.alloc(8);
	b.writeBigUInt64LE(BigInt(n));
	return b;
};

/** MS-DOS time and date of a moment (local fields are the UTC ones: a zip has no zone, and a restored file is not about the hour). */
function dosTime(ms: number | null): { time: number; date: number } {
	const d = new Date(ms ?? Date.now());
	const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
	return {
		time:
			(d.getUTCHours() << 11) |
			(d.getUTCMinutes() << 5) |
			(d.getUTCSeconds() >> 1),
		date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
	};
}

export interface ZipItem {
	/** `/`-separated, relative, no `..`; a folder ends with a slash (or `dir`). */
	name: string;
	dir?: boolean;
	mtime?: number | null;
	mode?: number;
	/** The bytes of a file, in order. */
	body?: AsyncIterable<Buffer>;
}

/** Why a name cannot go into the zip: it must stay below the folder the zip is unpacked into. */
export const zipNameProblem = (name: string): string | null => {
	if (name === "" || name.startsWith("/")) return "has no name or is absolute";
	if (name.split("/").some((s) => s === ".." || s === ""))
		return "leads out of the folder or has an empty part";
	if (name.includes("\0") || name.includes("\\")) return "has a bad character";
	return null;
};

interface Done {
	name: Buffer;
	crc: number;
	size: number;
	offset: number;
	dir: boolean;
	time: number;
	date: number;
	mode: number;
}

const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const CENTRAL = 0x02014b50;
const EOCD64 = 0x06064b50;
const LOCATOR64 = 0x07064b50;
const EOCD = 0x06054b50;

/**
 * Streams a zip of `items` (store method, ZIP64 fields on every file, sizes and CRC after the data in a data descriptor, so nothing
 * has to be known in advance). Names that could leave the unpacking folder are refused (`zipNameProblem`).
 */
export async function* zipStream(
	items: AsyncIterable<ZipItem>,
): AsyncGenerator<Buffer> {
	let offset = 0;
	const done: Done[] = [];
	const emit = (b: Buffer): Buffer => {
		offset += b.length;
		return b;
	};
	for await (const item of items) {
		const dir = item.dir === true || item.name.endsWith("/");
		const clean = item.name.replace(/\/+$/, "");
		const problem = zipNameProblem(clean);
		if (problem) throw new Error(`"${item.name}" ${problem}`);
		const name = Buffer.from(dir ? `${clean}/` : clean, "utf8");
		const { time, date } = dosTime(item.mtime ?? null);
		const start = offset;
		// bit 3: sizes and CRC follow the data; bit 11: the name is UTF-8
		const flags = dir ? 0x0800 : 0x0808;
		yield emit(
			Buffer.concat([
				u32(LOCAL),
				u16(dir ? 20 : 45),
				u16(flags),
				u16(0),
				u16(time),
				u16(date),
				u32(0),
				u32(dir ? 0 : 0xffffffff),
				u32(dir ? 0 : 0xffffffff),
				u16(name.length),
				u16(dir ? 0 : 20),
				name,
				// a ZIP64 extra field in the local header makes the descriptor 8 bytes wide
				...(dir ? [] : [u16(1), u16(16), u64(0), u64(0)]),
			]),
		);
		let crc = 0;
		let size = 0;
		if (!dir && item.body)
			for await (const chunk of item.body) {
				crc = crc32(chunk, crc);
				size += chunk.length;
				yield emit(chunk);
			}
		if (!dir)
			yield emit(
				Buffer.concat([u32(DESCRIPTOR), u32(crc), u64(size), u64(size)]),
			);
		done.push({
			name,
			crc,
			size,
			offset: start,
			dir,
			time,
			date,
			mode: item.mode ?? (dir ? 0o755 : 0o644),
		});
	}
	const cdStart = offset;
	for (const e of done) {
		yield emit(
			Buffer.concat([
				u32(CENTRAL),
				// made by Unix (3), version 4.5
				u16((3 << 8) | 45),
				u16(e.dir ? 20 : 45),
				u16(e.dir ? 0x0800 : 0x0808),
				u16(0),
				u16(e.time),
				u16(e.date),
				u32(e.crc),
				u32(0xffffffff),
				u32(0xffffffff),
				u16(e.name.length),
				u16(28),
				u16(0),
				u16(0),
				u16(0),
				u32(((e.dir ? 0o40000 : 0o100000) | (e.mode & 0o7777)) * 65536),
				u32(0xffffffff),
				e.name,
				u16(1),
				u16(24),
				u64(e.size),
				u64(e.size),
				u64(e.offset),
			]),
		);
	}
	const cdSize = offset - cdStart;
	const eocd64At = offset;
	yield emit(
		Buffer.concat([
			u32(EOCD64),
			u64(44),
			u16(45),
			u16(45),
			u32(0),
			u32(0),
			u64(done.length),
			u64(done.length),
			u64(cdSize),
			u64(cdStart),
		]),
	);
	yield emit(Buffer.concat([u32(LOCATOR64), u32(0), u64(eocd64At), u32(1)]));
	yield emit(
		Buffer.concat([
			u32(EOCD),
			u16(0),
			u16(0),
			u16(0xffff),
			u16(0xffff),
			u32(0xffffffff),
			u32(0xffffffff),
			u16(0),
		]),
	);
}

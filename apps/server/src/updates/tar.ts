import { createGunzip } from "node:zlib";
import { NEO_UPDATE, NeoError } from "@neo/shared";

/**
 * A streaming reader for the release tarball (`.tar.gz`), used twice: by neo (the preview of an upload) and by the root
 * helper (the checks before anything is unpacked, then the unpacking). It reads ustar, GNU (`L`, `K`) and pax (`x`, `g`)
 * headers and understands regular files, directories, symbolic links and hard links (the real release has hundreds of
 * them). Anything else is refused. It never touches the file system itself; `extract.ts` does, behind the same checks.
 *
 * What a name or a link may be is decided here and nowhere else:
 *  - no absolute name, no `.` or `..` component, no empty component, no control character or NUL, valid UTF-8, bounded
 *    length and depth, and every entry below the single top folder of the archive;
 *  - no entry is written through a symbolic link or below a file of the archive (every proper prefix of a path is checked
 *    against the links and files seen so far), and no path appears twice;
 *  - a symbolic link is relative and lexically never above the top folder, and no target walks past another link (checked
 *    again against the whole archive at the end), so a chain of links cannot lead out; a hard link points at a
 *    regular file that was in the archive before it.
 */

export type TarKind = "file" | "dir" | "symlink" | "hardlink";

export interface TarEntry {
	/** Relative, normalised, no trailing slash; the first component is the top folder. */
	path: string;
	kind: TarKind;
	/** Permission bits of the header (the extractor normalises them). */
	mode: number;
	size: number;
	/** Symbolic link: the target as written. Hard link: the path of the earlier file. */
	target?: string;
}

/** Receives the bytes of one regular file. */
export interface TarSink {
	write(chunk: Buffer): void | Promise<void>;
	end(): void | Promise<void>;
	/** The archive ended badly in the middle of this file. */
	abort?(): void | Promise<void>;
}

export interface TarLimits {
	maxEntries: number;
	maxUnpackedBytes: number;
	maxNameBytes: number;
	maxDepth: number;
	/** The top folder every path must be below (`neo` for a release). */
	top: string;
}

export const RELEASE_LIMITS: TarLimits = {
	maxEntries: NEO_UPDATE.MAX_ENTRIES,
	maxUnpackedBytes: NEO_UPDATE.MAX_UNPACKED_BYTES,
	maxNameBytes: NEO_UPDATE.MAX_NAME_BYTES,
	maxDepth: NEO_UPDATE.MAX_DEPTH,
	top: "neo",
};

const BLOCK = 512;
const MAX_PAX_BYTES = 64 * 1024;
const MAX_LONG_NAME_BYTES = 8192;
const COMPONENT_MAX_BYTES = 255;

const bad = (message: string): NeoError =>
	new NeoError("INVALID", `The release archive is not usable: ${message}`);

const utf8 = new TextDecoder("utf-8", { fatal: true });

function decode(bytes: Buffer, what: string): string {
	try {
		return utf8.decode(bytes);
	} catch {
		throw bad(`${what} is not valid UTF-8`);
	}
}

/** The text of a NUL-padded field. */
function cString(field: Buffer): Buffer {
	const end = field.indexOf(0);
	return end === -1 ? field : field.subarray(0, end);
}

function octal(field: Buffer, what: string): number {
	const text = cString(field)
		.toString("latin1")
		.replace(/ +$/g, "")
		.replace(/^ +/g, "");
	if (text === "") return 0;
	if (!/^[0-7]+$/.test(text)) throw bad(`${what} is not an octal number`);
	const value = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(value)) throw bad(`${what} is too large`);
	return value;
}

/** Reads a stream of bytes in exact pieces. */
class Reader {
	private pending: Buffer = Buffer.alloc(0);
	private readonly iterator: AsyncIterator<Buffer>;
	private finished = false;
	total = 0;

	constructor(
		source: AsyncIterable<Buffer>,
		private readonly cap: number,
	) {
		this.iterator = source[Symbol.asyncIterator]();
	}

	private async fill(): Promise<boolean> {
		if (this.finished) return false;
		const next = await this.iterator.next();
		if (next.done) {
			this.finished = true;
			return false;
		}
		const chunk = next.value as Buffer;
		this.total += chunk.length;
		if (this.total > this.cap)
			throw bad("it unpacks to more than the allowed size");
		this.pending =
			this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
		return true;
	}

	/** Exactly `n` bytes; null when the stream ended before the first of them. */
	async read(n: number): Promise<Buffer | null> {
		while (this.pending.length < n) {
			if (!(await this.fill())) {
				if (this.pending.length === 0) return null;
				throw bad("it ends in the middle of an entry");
			}
		}
		const out = this.pending.subarray(0, n);
		this.pending = this.pending.subarray(n);
		return out;
	}

	/** Hands `n` bytes to `each`, piece by piece. */
	async pipe(
		n: number,
		each: (chunk: Buffer) => void | Promise<void>,
	): Promise<void> {
		let left = n;
		while (left > 0) {
			if (this.pending.length === 0 && !(await this.fill()))
				throw bad("it ends in the middle of a file");
			const take = Math.min(left, this.pending.length);
			const piece = this.pending.subarray(0, take);
			this.pending = this.pending.subarray(take);
			left -= take;
			await each(piece);
		}
	}

	async skip(n: number): Promise<void> {
		await this.pipe(n, () => {});
	}

	/** Reads to the end, so the gzip checksum is verified too. */
	async drain(): Promise<void> {
		this.pending = Buffer.alloc(0);
		while (await this.fill()) this.pending = Buffer.alloc(0);
	}
}

function isZero(block: Buffer): boolean {
	for (const byte of block) if (byte !== 0) return false;
	return true;
}

function checksumOk(block: Buffer): boolean {
	const stored = octal(block.subarray(148, 156), "the header checksum");
	let sum = 0;
	for (let i = 0; i < BLOCK; i += 1)
		sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
	return sum === stored;
}

/** `len key=value\n` records of a pax header. */
function parsePax(data: Buffer): Map<string, string> {
	const out = new Map<string, string>();
	let at = 0;
	while (at < data.length) {
		const space = data.indexOf(0x20, at);
		if (space === -1) throw bad("a pax record is malformed");
		const lengthText = data.subarray(at, space).toString("latin1");
		if (!/^[0-9]{1,7}$/.test(lengthText))
			throw bad("a pax record is malformed");
		const length = Number(lengthText);
		if (
			length <= space - at + 1 ||
			at + length > data.length ||
			data[at + length - 1] !== 0x0a
		)
			throw bad("a pax record is malformed");
		const record = data.subarray(space + 1, at + length - 1);
		const eq = record.indexOf(0x3d);
		if (eq === -1) throw bad("a pax record is malformed");
		out.set(
			record.subarray(0, eq).toString("latin1"),
			decode(record.subarray(eq + 1), "a pax value"),
		);
		at += length;
	}
	return out;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Splits and checks a path of the archive; returns its components. */
export function checkPath(
	raw: string,
	limits: TarLimits,
	what = "a name",
): string[] {
	if (raw === "") throw bad(`${what} is empty`);
	if (Buffer.byteLength(raw) > limits.maxNameBytes)
		throw bad(`${what} is too long`);
	if (CONTROL.test(raw)) throw bad(`${what} has a control character`);
	if (raw.startsWith("/")) throw bad(`${what} is absolute`);
	const parts = raw.replace(/\/+$/, "").split("/");
	if (parts.length > limits.maxDepth) throw bad(`${what} is nested too deep`);
	for (const part of parts) {
		if (part === "") throw bad(`${what} has an empty component`);
		if (part === "." || part === "..")
			throw bad(`${what} has a "." or ".." component`);
		if (Buffer.byteLength(part) > COMPONENT_MAX_BYTES)
			throw bad(`${what} has a component that is too long`);
	}
	if (parts[0] !== limits.top) throw bad(`${what} is not below ${limits.top}/`);
	return parts;
}

/**
 * The components a symbolic link at `from` (components of its own path) points to, lexically; throws when it leaves the tree.
 * `kinds` is what the archive holds at each path: a target that walks past a symbolic link (`a/sh/../..` where `a/sh` is a
 * link) is refused, because the kernel resolves `..` after a link from the link's own target, not lexically, so a chain of
 * links could lead out of the tree although every target looks inside it.
 */
export function resolveLink(
	from: string[],
	target: string,
	limits: TarLimits,
	kinds: ReadonlyMap<string, TarKind> = new Map(),
): string[] {
	if (target === "") throw bad("a symbolic link has no target");
	if (Buffer.byteLength(target) > limits.maxNameBytes)
		throw bad("a symbolic link target is too long");
	if (CONTROL.test(target))
		throw bad("a symbolic link target has a control character");
	if (target.startsWith("/")) throw bad("a symbolic link target is absolute");
	const stack = from.slice(0, -1);
	for (const part of target.split("/")) {
		if (part === "" || part === ".") continue;
		if (kinds.get(stack.join("/")) === "symlink")
			throw bad("a symbolic link target goes through another symbolic link");
		if (part === "..") {
			stack.pop();
			if (stack.length === 0)
				throw bad("a symbolic link points out of the release");
		} else stack.push(part);
	}
	return stack;
}

export interface WalkResult {
	entries: number;
	unpackedBytes: number;
}

/**
 * Walks the archive. `onEntry` is called for every entry after its checks; for a regular file with content it may return a
 * sink (or null to skip the bytes). Throws a NeoError(INVALID) on anything it refuses.
 */
export async function walkTarGz(
	source: NodeJS.ReadableStream,
	onEntry: (entry: TarEntry) => Promise<TarSink | null> | TarSink | null,
	limits: TarLimits = RELEASE_LIMITS,
): Promise<WalkResult> {
	const gunzip = createGunzip();
	source.on("error", (error) => gunzip.destroy(error));
	source.pipe(gunzip);
	const reader = new Reader(
		gunzip,
		limits.maxUnpackedBytes + limits.maxEntries * 4096,
	);
	const seen = new Map<string, TarKind>();
	const links: { parts: string[]; target: string }[] = [];
	let entries = 0;
	let unpacked = 0;
	let longName: string | null = null;
	let longLink: string | null = null;
	let pax = new Map<string, string>();
	try {
		for (;;) {
			const block = await reader.read(BLOCK);
			if (block === null) throw bad("it has no end marker");
			if (isZero(block)) break;
			if (!checksumOk(block)) throw bad("a header checksum is wrong");
			const typeflag = String.fromCharCode(block[156] ?? 0);
			let size = octal(block.subarray(124, 136), "a size");
			let padded = Math.ceil(size / BLOCK) * BLOCK;

			if (
				typeflag === "L" ||
				typeflag === "K" ||
				typeflag === "x" ||
				typeflag === "g"
			) {
				const cap =
					typeflag === "x" || typeflag === "g"
						? MAX_PAX_BYTES
						: MAX_LONG_NAME_BYTES;
				if (size > cap) throw bad("a name record is too large");
				const data =
					(size === 0 ? Buffer.alloc(0) : await reader.read(padded))?.subarray(
						0,
						size,
					) ?? Buffer.alloc(0);
				if (typeflag === "L") longName = decode(cString(data), "a long name");
				else if (typeflag === "K")
					longLink = decode(cString(data), "a long link target");
				else if (typeflag === "x") pax = parsePax(data);
				continue;
			}

			const magic = block.subarray(257, 263).toString("latin1");
			let name = decode(cString(block.subarray(0, 100)), "a name");
			if (magic === "ustar\0") {
				const prefix = decode(
					cString(block.subarray(345, 500)),
					"a name prefix",
				);
				if (prefix !== "") name = `${prefix}/${name}`;
			}
			let link = decode(cString(block.subarray(157, 257)), "a link target");
			if (longName !== null) name = longName;
			if (longLink !== null) link = longLink;
			const paxPath = pax.get("path");
			if (paxPath !== undefined) name = paxPath;
			const paxLink = pax.get("linkpath");
			if (paxLink !== undefined) link = paxLink;
			const paxSize = pax.get("size");
			if (paxSize !== undefined) {
				if (!/^[0-9]{1,15}$/.test(paxSize))
					throw bad("a pax size is malformed");
				size = Number(paxSize);
				padded = Math.ceil(size / BLOCK) * BLOCK;
			}
			longName = null;
			longLink = null;
			pax = new Map();

			let kind: TarKind;
			switch (typeflag) {
				case "0":
				case "\0":
					kind = "file";
					break;
				case "5":
					kind = "dir";
					break;
				case "2":
					kind = "symlink";
					break;
				case "1":
					kind = "hardlink";
					break;
				default:
					throw bad(
						`it holds an entry of a kind neod does not unpack (type ${JSON.stringify(typeflag)})`,
					);
			}
			if (kind !== "file" && size !== 0)
				throw bad("a folder or link has content");

			entries += 1;
			if (entries > limits.maxEntries) throw bad("it has too many entries");
			unpacked += size;
			if (unpacked > limits.maxUnpackedBytes)
				throw bad("it unpacks to more than the allowed size");

			const parts = checkPath(name, limits);
			const path = parts.join("/");
			if (seen.has(path)) throw bad("a path appears twice");
			for (let i = 1; i < parts.length; i += 1) {
				const prefixKind = seen.get(parts.slice(0, i).join("/"));
				if (prefixKind === "symlink")
					throw bad("an entry is written through a symbolic link");
				if (prefixKind === "file" || prefixKind === "hardlink")
					throw bad("an entry is below a file");
			}
			const entry: TarEntry = {
				path,
				kind,
				mode: octal(block.subarray(100, 108), "a mode") & 0o7777,
				size,
			};
			if (kind === "symlink") {
				resolveLink(parts, link, limits, seen);
				links.push({ parts, target: link });
				entry.target = link;
			} else if (kind === "hardlink") {
				const targetParts = checkPath(link, limits, "a hard link target");
				const targetPath = targetParts.join("/");
				const targetKind = seen.get(targetPath);
				if (targetKind !== "file" && targetKind !== "hardlink")
					throw bad(
						"a hard link points at something that is not an earlier file",
					);
				for (let i = 1; i < targetParts.length; i += 1)
					if (seen.get(targetParts.slice(0, i).join("/")) === "symlink")
						throw bad("a hard link goes through a symbolic link");
				entry.target = targetPath;
			}
			seen.set(path, kind);

			const sink = await onEntry(entry);
			if (kind === "file" && size > 0) {
				try {
					if (sink) await reader.pipe(size, (chunk) => sink.write(chunk));
					else await reader.skip(size);
				} catch (error) {
					await sink?.abort?.();
					throw error;
				}
				await sink?.end();
				const pad = padded - size;
				if (pad > 0) await reader.skip(pad);
			} else if (sink) {
				await sink.end();
			}
		}
		// A link may point through a link that comes later in the archive: check them all again against the whole of it.
		for (const link of links)
			resolveLink(link.parts, link.target, limits, seen);
		await reader.drain();
	} finally {
		gunzip.destroy();
		source.unpipe(gunzip);
	}
	return { entries, unpackedBytes: unpacked };
}

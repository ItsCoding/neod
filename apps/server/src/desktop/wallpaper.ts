import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	createReadStream,
	existsSync,
	mkdirSync,
	type ReadStream,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	WALLPAPER,
	WALLPAPER_HASH,
	type WallpaperUploadResult,
} from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import { writeAudit } from "../auth/audit.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import type { Db } from "../db/open.js";
import type { PanelPolicy } from "../panel-policy.js";

// The custom wallpaper of the Desktop view (spec 9.8). The browser re-encodes the picture to WebP (or to JPEG, where it has no
// WebP encoder), which strips its metadata, but the server trusts nothing the browser says: it checks the bytes itself, keeps the file under a name it
// computed (the SHA-256 of the content), and serves it with headers that make a browser treat it as an image and nothing else.

export class WallpaperError extends Error {
	constructor(
		readonly status: 400 | 413,
		message: string,
	) {
		super(message);
		this.name = "WallpaperError";
	}
}

const bad = (message: string) => new WallpaperError(400, message);

/**
 * The only chunks a wallpaper may have: the container header, the picture and its alpha plane, and the colour profile.
 * Everything else is refused, not skipped: EXIF and XMP carry metadata (GPS, device, edit history), ANIM and ANMF make an
 * animation, and an unknown chunk is room for anything.
 */
const ALLOWED_CHUNKS = new Set(["VP8X", "VP8 ", "VP8L", "ALPH", "ICCP"]);
const VP8X_ANIMATION = 0x02;
const VP8X_XMP = 0x04;
const VP8X_EXIF = 0x08;
const VP8X_ALPHA = 0x10;
const VP8X_ICC = 0x20;
/** One colour profile is allowed, before the picture; real profiles are a few KB (sRGB: ~3 KB). */
const MAX_ICCP_BYTES = 16 * 1024;

function u24(buf: Buffer, at: number): number {
	return buf.readUIntLE(at, 3);
}

/** Width and height of a lossy bitstream (`VP8 `): the key frame header after the 3-byte frame tag. */
function vp8Size(p: Buffer): { width: number; height: number } {
	if (p.length < 10) throw bad("That is not a valid WebP picture");
	// Bit 0 of the frame tag is 0 for a key frame; the start code follows.
	if (
		(p.readUInt8(0) & 1) !== 0 ||
		p.readUInt8(3) !== 0x9d ||
		p.readUInt8(4) !== 0x01 ||
		p.readUInt8(5) !== 0x2a
	)
		throw bad("That is not a valid WebP picture");
	return {
		width: p.readUInt16LE(6) & 0x3fff,
		height: p.readUInt16LE(8) & 0x3fff,
	};
}

/** Width and height of a lossless bitstream (`VP8L`): signature 0x2f, then 14 + 14 bits, an alpha bit and a 3-bit version. */
function vp8lSize(p: Buffer): { width: number; height: number } {
	if (p.length < 5 || p.readUInt8(0) !== 0x2f)
		throw bad("That is not a valid WebP picture");
	const bits = p.readUInt32LE(1);
	if (bits >>> 29 !== 0) throw bad("That is not a valid WebP picture");
	return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

/**
 * Checks that the bytes are one still WebP picture and nothing else, and returns its size. The container must be exact:
 * the RIFF length is the file length (no bytes appended, which is how a picture doubles as another format), every chunk
 * is on the allow-list and fits, and the picture's own header is well formed and within `WALLPAPER.MAX_SIDE`. The picture
 * data itself is not decoded here (no decoder in the server); a browser decodes it as an image and cannot run it.
 */
export function inspectWebp(buf: Buffer): { width: number; height: number } {
	if (buf.length > WALLPAPER.MAX_BYTES)
		throw new WallpaperError(413, "That picture is too large");
	if (
		buf.length < 20 ||
		buf.toString("latin1", 0, 4) !== "RIFF" ||
		buf.toString("latin1", 8, 12) !== "WEBP"
	)
		throw bad("That is not a WebP picture");
	// The size field counts everything after itself, so the file is exactly 8 bytes longer.
	if (buf.readUInt32LE(4) + 8 !== buf.length || buf.length % 2 !== 0)
		throw bad("That is not a valid WebP picture");

	let at = 12;
	let canvas: { width: number; height: number } | null = null;
	let image: { width: number; height: number } | null = null;
	let first = true;
	let sawAlpha = false;
	let sawIcc = false;
	let flags = 0;
	let lossless = false;
	while (at < buf.length) {
		if (at + 8 > buf.length) throw bad("That is not a valid WebP picture");
		const id = buf.toString("latin1", at, at + 4);
		const size = buf.readUInt32LE(at + 4);
		const end = at + 8 + size;
		// An odd payload is followed by one pad byte, which the RIFF length includes.
		const next = end + (size % 2);
		if (end > buf.length || next > buf.length)
			throw bad("That is not a valid WebP picture");
		if (!ALLOWED_CHUNKS.has(id))
			throw bad(
				id === "EXIF" || id === "XMP "
					? "That picture carries metadata; re-encode it without"
					: "That WebP has parts that are not allowed",
			);
		const payload = buf.subarray(at + 8, end);
		if (id === "VP8X") {
			if (!first || size !== 10) throw bad("That is not a valid WebP picture");
			flags = payload.readUInt8(0);
			if (flags & (VP8X_ANIMATION | VP8X_XMP | VP8X_EXIF))
				throw bad("Animated pictures and pictures with metadata are refused");
			canvas = { width: u24(payload, 4) + 1, height: u24(payload, 7) + 1 };
		} else if (id === "ICCP") {
			// At most one, small, after the header and before anything else: it is not a place to carry a payload.
			if (!canvas || image || sawAlpha || sawIcc || size > MAX_ICCP_BYTES)
				throw bad("That is not a valid WebP picture");
			sawIcc = true;
		} else if (id === "ALPH") {
			if (!canvas || image || sawAlpha)
				throw bad("That is not a valid WebP picture");
			sawAlpha = true;
		} else {
			if (image) throw bad("That is not a valid WebP picture");
			lossless = id === "VP8L";
			image = lossless ? vp8lSize(payload) : vp8Size(payload);
		}
		first = false;
		at = next;
	}
	if (!image) throw bad("That is not a valid WebP picture");
	// The header's flags say what the file holds: a profile or alpha plane the flags do not announce is smuggled in, and an
	// alpha plane belongs to a lossy picture only (a lossless one carries its own alpha).
	if (((flags & VP8X_ICC) !== 0) !== sawIcc)
		throw bad("That is not a valid WebP picture");
	if (sawAlpha && (lossless || (flags & VP8X_ALPHA) === 0))
		throw bad("That is not a valid WebP picture");
	if (
		canvas &&
		(canvas.width !== image.width || canvas.height !== image.height)
	)
		throw bad("That is not a valid WebP picture");
	if (
		image.width < 1 ||
		image.height < 1 ||
		image.width > WALLPAPER.MAX_SIDE ||
		image.height > WALLPAPER.MAX_SIDE
	)
		throw new WallpaperError(
			400,
			`That picture is too large; the longest side is at most ${WALLPAPER.MAX_SIDE} pixels`,
		);
	return image;
}

// ---- JPEG ----
//
// A browser without a WebP encoder (Safari) hands over a canvas JPEG instead. The structure is checked as strictly as a
// WebP's: the file is exactly one still picture and nothing else. Unlike WebP, the metadata is not refused but removed:
// every encoder adds its own (Chrome an ICC profile, Apple's ImageIO possibly Exif, Adobe or a larger profile), and the
// browser cannot be asked to leave it out. The server writes the stored file itself: SOI, one fixed JFIF stamp, the
// tables, the frame header and the scans as they came, EOI. Every APPn and COM segment is dropped, so Exif/GPS, XMP and
// comments are never stored; only the structure that is not metadata (anything unknown, a bad length, a second frame,
// bytes after the end) is still refused.

const JPEG_SOI = 0xd8;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
const JPEG_DQT = 0xdb;
const JPEG_DHT = 0xc4;
const JPEG_DRI = 0xdd;
const JPEG_COM = 0xfe;
const SOI_BYTES = Buffer.from([0xff, JPEG_SOI]);
const EOI_BYTES = Buffer.from([0xff, JPEG_EOI]);
/** The one JFIF stamp of a stored file: version 1.01, no density unit (1:1), no thumbnail. */
const JFIF_STAMP = Buffer.from([
	0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
	0x01, 0x00, 0x01, 0x00, 0x00,
]);
/** Baseline, extended sequential and progressive Huffman: what browsers write and read. No arithmetic, lossless or hierarchical. */
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2]);

/** A `DQT` payload: tables of `1 + 64` (8 bit) or `1 + 128` (16 bit) bytes, exactly filling it. */
function checkDqt(p: Buffer): boolean {
	let at = 0;
	if (p.length === 0) return false;
	while (at < p.length) {
		const info = p.readUInt8(at);
		if (info >> 4 > 1 || (info & 0x0f) > 3) return false;
		at += 1 + (info >> 4 === 0 ? 64 : 128);
	}
	return at === p.length;
}

/** A `DHT` payload: tables of class/id, 16 length counts and as many symbols as they add up to, exactly filling it. */
function checkDht(p: Buffer): boolean {
	let at = 0;
	if (p.length === 0) return false;
	while (at < p.length) {
		if (at + 17 > p.length) return false;
		const info = p.readUInt8(at);
		if (info >> 4 > 1 || (info & 0x0f) > 3) return false;
		let symbols = 0;
		for (let i = 1; i <= 16; i++) symbols += p.readUInt8(at + i);
		if (symbols > 256) return false;
		at += 17 + symbols;
	}
	return at === p.length;
}

/** An application segment (`APP0` to `APP15`: JFIF, Exif, XMP, ICC, Adobe, MPF...) or a comment: dropped, never stored. */
const isMetadataMarker = (marker: number): boolean =>
	(marker >= 0xe0 && marker <= 0xef) || marker === JPEG_COM;

/**
 * Checks that the bytes are one still JPEG picture and returns the file to store, with its size. Start of image first;
 * then a sequence of segments: application segments and comments (dropped), quantisation and Huffman tables whose
 * lengths add up exactly, a restart interval, one frame header, and scans (all kept as they came); every scan's
 * entropy-coded data is walked to the next marker; the end-of-image marker is the last two bytes of the file (a picture
 * that carries bytes after its end doubles as another format). Anything else is refused. The returned file is
 * SOI, the fixed JFIF stamp, the kept segments, EOI. The picture data is not decoded here (no decoder in the server); a
 * browser decodes it as an image.
 */
export function cleanWallpaperJpeg(buf: Buffer): {
	bytes: Buffer;
	width: number;
	height: number;
} {
	if (buf.length > WALLPAPER.MAX_BYTES)
		throw new WallpaperError(413, "That picture is too large");
	const broken = () => bad("That is not a valid JPEG picture");
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== JPEG_SOI) throw broken();
	let at = 2;
	let frame: { width: number; height: number; components: number } | null =
		null;
	let scans = 0;
	const kept: Buffer[] = [];
	while (true) {
		// A marker is 0xFF and one code byte that is neither 0 (a stuffed byte) nor 0xFF (fill: never written by an encoder).
		if (at + 2 > buf.length || buf[at] !== 0xff) throw broken();
		const start = at;
		const marker = buf[at + 1] as number;
		at += 2;
		if (marker === JPEG_EOI) {
			if (at !== buf.length) throw broken(); // nothing after the end
			break;
		}
		if (at + 2 > buf.length) throw broken();
		const size = buf.readUInt16BE(at);
		const end = at + size;
		if (size < 2 || end > buf.length) throw broken();
		const payload = buf.subarray(at + 2, end);
		if (isMetadataMarker(marker)) {
			// Skipped whole by its own length; its content is never looked at and never stored.
		} else if (marker === JPEG_DQT) {
			if (!checkDqt(payload)) throw broken();
			kept.push(buf.subarray(start, end));
		} else if (marker === JPEG_DHT) {
			if (!checkDht(payload)) throw broken();
			kept.push(buf.subarray(start, end));
		} else if (marker === JPEG_DRI) {
			if (size !== 4) throw broken();
			kept.push(buf.subarray(start, end));
		} else if (JPEG_FRAMES.has(marker)) {
			if (frame || scans > 0) throw broken();
			if (payload.length < 6) throw broken();
			const components = payload.readUInt8(5);
			if (
				payload.readUInt8(0) !== 8 ||
				(components !== 1 && components !== 3) ||
				payload.length !== 6 + 3 * components
			)
				throw broken();
			frame = {
				height: payload.readUInt16BE(1),
				width: payload.readUInt16BE(3),
				components,
			};
			if (frame.width < 1 || frame.height < 1) throw broken();
			kept.push(buf.subarray(start, end));
		} else if (marker === JPEG_SOS) {
			if (!frame) throw broken();
			const parts = payload.length > 0 ? payload.readUInt8(0) : 0;
			if (
				parts < 1 ||
				parts > frame.components ||
				payload.length !== 4 + 2 * parts
			)
				throw broken();
			scans += 1;
			// The entropy-coded data: up to the next marker that is not a stuffed byte (FF 00) or a restart (FF D0-D7).
			let next = end;
			while (next < buf.length) {
				if (buf[next] === 0xff) {
					const code = buf[next + 1];
					if (code === undefined || code === 0xff) throw broken();
					if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) break;
					next += 2;
				} else next += 1;
			}
			if (next === end || next + 2 > buf.length) throw broken();
			kept.push(buf.subarray(start, next));
			at = next;
			continue;
		} else {
			// DNL, DAC, a second SOI, restarts outside a scan, arithmetic and lossless frames, reserved codes.
			throw bad("That JPEG has parts that are not allowed");
		}
		at = end;
	}
	if (!frame || scans === 0) throw broken();
	if (frame.width > WALLPAPER.MAX_SIDE || frame.height > WALLPAPER.MAX_SIDE)
		throw new WallpaperError(
			400,
			`That picture is too large; the longest side is at most ${WALLPAPER.MAX_SIDE} pixels`,
		);
	return {
		bytes: Buffer.concat([SOI_BYTES, JFIF_STAMP, ...kept, EOI_BYTES]),
		width: frame.width,
		height: frame.height,
	};
}

/** The size of a JPEG that `cleanWallpaperJpeg` accepts. */
export function inspectWallpaperJpeg(buf: Buffer): {
	width: number;
	height: number;
} {
	const { width, height } = cleanWallpaperJpeg(buf);
	return { width, height };
}

/** The two formats a wallpaper may have, by file extension and by the type it is served with. */
export type WallpaperKind = "webp" | "jpeg";
const KIND_EXT: Record<WallpaperKind, string> = { webp: "webp", jpeg: "jpg" };
export const WALLPAPER_MIME: Record<WallpaperKind, string> = {
	webp: "image/webp",
	jpeg: "image/jpeg",
};
const KINDS = Object.keys(KIND_EXT) as WallpaperKind[];

/**
 * Which format these bytes are, from the first bytes (what the client says decides nothing), checked strictly, and the
 * bytes to store: a WebP as it is, a JPEG rewritten without its metadata.
 */
export function inspectWallpaper(buf: Buffer): {
	kind: WallpaperKind;
	bytes: Buffer;
	width: number;
	height: number;
} {
	if (buf.length >= 2 && buf[0] === 0xff && buf[1] === JPEG_SOI)
		return { kind: "jpeg", ...cleanWallpaperJpeg(buf) };
	return { kind: "webp", bytes: buf, ...inspectWebp(buf) };
}

const FILE = /^([a-f0-9]{64})\.(?:webp|jpg)$/;

/** The folder of the custom wallpaper: `<dir>/<sha256>.webp` or `.jpg`, directory 0700, files 0600. At most one is kept once prefs settle. */
export class WallpaperStore {
	constructor(readonly dir: string) {}

	private ensure(): void {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		chmodSync(this.dir, 0o700);
	}

	/** The name is computed from the content and the hash is validated, so no input ever becomes part of a path. */
	private file(hash: string, kind: WallpaperKind): string {
		if (!WALLPAPER_HASH.test(hash)) throw bad("No such wallpaper");
		return join(this.dir, `${hash}.${KIND_EXT[kind]}`);
	}

	/** The stored file of a hash and its format, or null. */
	private find(hash: string): { path: string; kind: WallpaperKind } | null {
		if (!WALLPAPER_HASH.test(hash)) return null;
		for (const kind of KINDS) {
			const path = this.file(hash, kind);
			if (existsSync(path)) return { path, kind };
		}
		return null;
	}

	/** Validates and stores the picture (a JPEG without its metadata); the hash is that of the stored bytes. The same picture twice is the same file. */
	save(upload: Buffer): string {
		const { kind, bytes: buf } = inspectWallpaper(upload);
		this.ensure();
		const hash = createHash("sha256").update(buf).digest("hex");
		const target = this.file(hash, kind);
		if (!existsSync(target)) {
			const tmp = join(this.dir, `.tmp-${randomBytes(8).toString("hex")}`);
			writeFileSync(tmp, buf, { mode: 0o600, flag: "wx" });
			renameSync(tmp, target);
		}
		return hash;
	}

	has(hash: string): boolean {
		return this.find(hash) !== null;
	}

	/** A stream of the stored picture and the type to serve it with, or null. */
	open(hash: string): { stream: ReadStream; mime: string } | null {
		const found = this.find(hash);
		if (!found) return null;
		return {
			stream: createReadStream(found.path),
			mime: WALLPAPER_MIME[found.kind],
		};
	}

	/** Deletes one stored picture (no-op for an unknown or malformed hash). */
	remove(hash: string): void {
		if (!WALLPAPER_HASH.test(hash)) return;
		for (const kind of KINDS) rmSync(this.file(hash, kind), { force: true });
	}

	/** Deletes every stored picture except `keep` (and any leftover temporary file). */
	prune(keep: readonly string[]): void {
		let names: string[];
		try {
			names = readdirSync(this.dir);
		} catch {
			return;
		}
		for (const name of names) {
			const match = FILE.exec(name);
			if (match?.[1] !== undefined && keep.includes(match[1])) continue;
			rmSync(join(this.dir, name), { force: true, recursive: false });
		}
	}
}

export interface WallpaperRouteDeps {
	store: () => WallpaperStore | undefined;
	auth: Auth;
	networkOf: NetworkOfRequest;
	csrf: Csrf;
	db: Db;
	clock: () => number;
	policy: PanelPolicy;
	/** The `desktop` feature is on. */
	enabled: () => boolean;
	/** Hashes that must survive an upload's cleanup: the current preference. */
	current: () => string | null;
}

/**
 * `POST /desktop/wallpaper` (the body is the picture; session cookie, `x-neo-csrf`, and the app-wide Origin hook as for
 * every non-GET call) answers `{ hash }`. `GET /desktop/wallpaper/<hash>` serves a stored picture to a signed-in session.
 */
export function registerWallpaperRoutes(
	app: FastifyInstance,
	deps: WallpaperRouteDeps,
): void {
	// Encapsulated: the body parsers below exist for the upload route only.
	void app.register(async (scope) => {
		// Both labels only choose the parser; whatever the client calls the file, its bytes are checked.
		scope.addContentTypeParser(
			["application/octet-stream", "image/webp", "image/jpeg"],
			{ parseAs: "buffer", bodyLimit: WALLPAPER.MAX_BYTES },
			(_request, body, done) => done(null, body),
		);

		// Session, CSRF token and feature are decided before Fastify reads the body: a caller without them (anyone can forge
		// an Origin header with curl) must not make neo buffer up to 4 MB per request. The app-wide Origin hook ran first.
		type Session = NonNullable<ReturnType<Auth["validate"]>>;
		const sessions = new WeakMap<object, Session>();
		scope.addHook("onRequest", async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			const token = request.headers["x-neo-csrf"];
			if (
				!deps.csrf.valid(
					session.id,
					typeof token === "string" ? token : undefined,
				)
			)
				return reply.code(403).send({ error: "CSRF token missing or wrong" });
			if (!deps.enabled() || !deps.store())
				return reply.code(404).send({ error: "The desktop is not enabled" });
			sessions.set(request, session);
		});

		scope.post(
			WALLPAPER.PATH,
			{ bodyLimit: WALLPAPER.MAX_BYTES },
			async (request, reply) => {
				const session = sessions.get(request);
				const store = deps.store();
				if (!session || !store)
					return reply.code(401).send({ error: "Sign in first" });
				if (!Buffer.isBuffer(request.body))
					return reply
						.code(400)
						.send({ error: "Send the picture as the body" });
				try {
					const hash = store.save(request.body);
					// An earlier upload that was never applied is dropped; the one in use stays until the preference changes.
					const current = deps.current();
					store.prune(current === null ? [hash] : [hash, current]);
					writeAudit(deps.db, deps.clock(), {
						actor: session.ownerId,
						action: "desktop.wallpaper.upload",
						target: hash.slice(0, 12),
						ip: deps.policy.clientIp(request),
					});
					const result: WallpaperUploadResult = { hash };
					return reply.code(200).send(result);
				} catch (error) {
					if (error instanceof WallpaperError)
						return reply.code(error.status).send({ error: error.message });
					throw error;
				}
			},
		);
	});

	app.get<{ Params: { hash: string } }>(
		`${WALLPAPER.PATH}/:hash`,
		// `ownCsp`: the app-wide hook keeps this route's policy instead of replacing it with the panel's.
		{ config: { ownCsp: true } },
		async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			// Only the panel itself (or the address bar: `none`) may load it. A sibling app of the same site is refused too; a
			// request without the header is an old browser or not a browser, and has the session cookie anyway.
			const site = request.headers["sec-fetch-site"];
			if (site !== undefined && site !== "same-origin" && site !== "none")
				return reply.code(403).send({ error: "Forbidden" });
			const store = deps.store();
			const { hash } = request.params;
			const opened =
				deps.enabled() && store && WALLPAPER_HASH.test(hash)
					? store.open(hash)
					: null;
			if (!opened) return reply.code(404).send({ error: "No such wallpaper" });
			const { stream, mime } = opened;
			// A picture and nothing else: no sniffing into a script, no document features, no embedding elsewhere.
			return reply
				.code(200)
				.header("content-type", mime)
				.header("x-content-type-options", "nosniff")
				.header(
					"content-security-policy",
					"default-src 'none'; sandbox; frame-ancestors 'none'",
				)
				.header("cross-origin-resource-policy", "same-origin")
				.header("cache-control", "private, max-age=31536000, immutable")
				.send(stream);
		},
	);
}

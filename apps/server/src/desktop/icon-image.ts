import { DESKTOP_ICON } from "@neo/shared";
import { inspectWebp } from "./wallpaper.js";

// Milestone AI: what the server accepts as an app's icon. The bytes come from an app on the owner's network, so nothing the
// app says about them is believed: the type comes from the magic bytes, the picture must be well formed, still (no
// animation), no larger than `DESKTOP_ICON.MAX_SIDE` and `MAX_BYTES`, and for PNG and WebP a file that carries anything after its end
// (a picture that doubles as another format) is refused (JPEG, GIF and ICO are not checked for trailing bytes: served with the sniffed type and nosniff they are only a picture). The picture data itself is not decoded (no decoder in the
// server); the browser decodes it in an `<img>`, which cannot run it.

export type IconKind = "png" | "jpeg" | "gif" | "webp" | "ico" | "svg";

export const ICON_MIME: Record<IconKind, string> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	ico: "image/x-icon",
	svg: "image/svg+xml",
};

export type IconInspection =
	{ ok: true; kind: IconKind; mime: string } | { ok: false; reason: string };

const refuse = (reason: string): IconInspection => ({ ok: false, reason });
const accept = (kind: IconKind): IconInspection => ({
	ok: true,
	kind,
	mime: ICON_MIME[kind],
});

const PNG_SIGNATURE = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function sideOk(width: number, height: number): boolean {
	return (
		width >= 1 &&
		height >= 1 &&
		width <= DESKTOP_ICON.MAX_SIDE &&
		height <= DESKTOP_ICON.MAX_SIDE
	);
}

/** A still PNG: IHDR first, a well-formed chunk list that ends with IEND at the last byte, no `acTL` (APNG). */
function inspectPng(buf: Buffer): IconInspection {
	if (buf.length < 8 + 25 + 12) return refuse("A truncated PNG");
	if (buf.readUInt32BE(8) !== 13 || buf.toString("latin1", 12, 16) !== "IHDR")
		return refuse("A PNG without its header");
	const width = buf.readUInt32BE(16);
	const height = buf.readUInt32BE(20);
	if (!sideOk(width, height)) return refuse("The picture is too large");
	let at = 8;
	let sawData = false;
	while (at + 12 <= buf.length) {
		const size = buf.readUInt32BE(at);
		const type = buf.toString("latin1", at + 4, at + 8);
		const end = at + 12 + size;
		if (end > buf.length) return refuse("A truncated PNG");
		if (type === "acTL" || type === "fcTL" || type === "fdAT")
			return refuse("Animated pictures are refused");
		if (type === "IDAT") sawData = true;
		if (type === "IEND")
			return end === buf.length && sawData
				? accept("png")
				: refuse("A PNG with bytes after its end");
		at = end;
	}
	return refuse("A PNG without its end");
}

/** A JPEG: the start marker, a frame header within the size limit. */
function inspectJpeg(buf: Buffer): IconInspection {
	let at = 2;
	while (at + 4 <= buf.length) {
		if (buf[at] !== 0xff) return refuse("A broken JPEG");
		let marker = buf[at + 1] as number;
		// fill bytes
		while (marker === 0xff && at + 2 < buf.length) {
			at += 1;
			marker = buf[at + 1] as number;
		}
		if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 1) {
			at += 2;
			continue;
		}
		if (marker === 0xd9 || marker === 0xda) break;
		const size = buf.readUInt16BE(at + 2);
		if (size < 2 || at + 2 + size > buf.length) return refuse("A broken JPEG");
		const isFrame =
			marker >= 0xc0 &&
			marker <= 0xcf &&
			marker !== 0xc4 &&
			marker !== 0xc8 &&
			marker !== 0xcc;
		if (isFrame) {
			if (size < 8) return refuse("A broken JPEG");
			const height = buf.readUInt16BE(at + 5);
			const width = buf.readUInt16BE(at + 7);
			return sideOk(width, height)
				? accept("jpeg")
				: refuse("The picture is too large");
		}
		at += 2 + size;
	}
	return refuse("A JPEG without a frame header");
}

/** A still GIF: the blocks are walked, more than one picture is an animation. */
function inspectGif(buf: Buffer): IconInspection {
	if (buf.length < 14) return refuse("A truncated GIF");
	const width = buf.readUInt16LE(6);
	const height = buf.readUInt16LE(8);
	if (!sideOk(width, height)) return refuse("The picture is too large");
	let at = 13;
	const flags = buf.readUInt8(10);
	if (flags & 0x80) at += 3 * 2 ** ((flags & 7) + 1);
	let frames = 0;
	const skipSubBlocks = (): boolean => {
		while (at < buf.length) {
			const size = buf.readUInt8(at);
			at += 1;
			if (size === 0) return true;
			at += size;
		}
		return false;
	};
	while (at < buf.length) {
		const block = buf.readUInt8(at);
		at += 1;
		if (block === 0x3b)
			return frames === 1 ? accept("gif") : refuse("No picture");
		if (block === 0x21) {
			at += 1;
			if (!skipSubBlocks()) return refuse("A truncated GIF");
		} else if (block === 0x2c) {
			frames += 1;
			if (frames > 1) return refuse("Animated pictures are refused");
			if (at + 9 > buf.length) return refuse("A truncated GIF");
			const local = buf.readUInt8(at + 8);
			at += 9;
			if (local & 0x80) at += 3 * 2 ** ((local & 7) + 1);
			at += 1;
			if (!skipSubBlocks()) return refuse("A truncated GIF");
		} else return refuse("A broken GIF");
	}
	return refuse("A GIF without its end");
}

function inspectWebpIcon(buf: Buffer): IconInspection {
	try {
		// Stricter than an icon needs (no metadata, no animation, no unknown part), and one reader for both uses of WebP.
		const { width, height } = inspectWebp(buf);
		return sideOk(width, height)
			? accept("webp")
			: refuse("The picture is too large");
	} catch {
		return refuse("Not a plain still WebP");
	}
}

/** An `.ico`: a directory of pictures, every one inside the file and either a PNG or a bitmap header. */
function inspectIco(buf: Buffer): IconInspection {
	if (buf.length < 22) return refuse("A truncated icon");
	const count = buf.readUInt16LE(4);
	if (count < 1 || count > 64)
		return refuse("An icon with no or too many pictures");
	const table = 6 + 16 * count;
	if (table > buf.length) return refuse("A truncated icon");
	for (let i = 0; i < count; i++) {
		const entry = 6 + 16 * i;
		const size = buf.readUInt32LE(entry + 8);
		const offset = buf.readUInt32LE(entry + 12);
		if (size < 8 || offset < table || offset + size > buf.length)
			return refuse("An icon whose picture is outside the file");
		const picture = buf.subarray(offset, offset + size);
		if (picture.subarray(0, 8).equals(PNG_SIGNATURE)) {
			if (!inspectPng(picture).ok) return refuse("An icon with a broken PNG");
		} else if (picture.readUInt32LE(0) !== 40) {
			return refuse("An icon with an unknown picture format");
		}
	}
	return accept("ico");
}

// ---- SVG ----
//
// An SVG is text from an app, up to 256 KB of it, scanned on the server's only thread. EVERY scan below is a loop over
// `indexOf` or single characters that never goes back: no regular expression runs over the file (a pattern with an
// unbounded look-ahead, or two adjacent quantifiers over overlapping classes, is quadratic: measured at 126 s for 256 KB).
// The only regular expressions left test ONE character, or the first few characters of a value. Each loop either moves
// forward past what it looked at, or looks at a bounded stretch, and the tests time pathological 256 KB inputs. (The
// first version of the encoding check was a regular expression with two adjacent `\s*` and took 126 s on 256 KB.)

/** `A-Z` to `a-z` only, so the string keeps its length (`toLowerCase` can change it) and positions stay valid. */
export const asciiLower = (text: string): string =>
	text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

// Character classes by code, not by a regular expression per character (the ASCII cases are the hot path). `c` is one
// character, or "" past the end (NaN code: every test is false).
const isLetter = (c: string): boolean => {
	const code = c.charCodeAt(0);
	return code >= 97 && code <= 122;
};
const isWordChar = (c: string): boolean => {
	const code = c.charCodeAt(0);
	return (
		(code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95
	);
};
const isNameChar = (c: string): boolean => {
	const code = c.charCodeAt(0);
	return (
		(code >= 97 && code <= 122) ||
		(code >= 48 && code <= 57) ||
		code === 95 ||
		code === 46 ||
		code === 45
	);
};
/** `\s`: the ASCII blanks by code, the Unicode ones by the regular expression. */
const isBlank = (c: string): boolean => {
	const code = c.charCodeAt(0);
	return (
		code === 32 || (code >= 9 && code <= 13) || (code > 127 && /\s/.test(c))
	);
};

/** The index of the first character from `from` that is not a blank. */
function skipBlanks(text: string, from: number): number {
	let i = from;
	while (i < text.length && isBlank(text.charAt(i))) i++;
	return i;
}

/** How many prolog items (declaration, comments, doctype) an SVG may open with. */
const MAX_PROLOG_ITEMS = 16;
/** The longest XML declaration accepted, in characters (a real one is under 60). */
const MAX_DECLARATION = 256;
/** The longest run of blanks and quotes allowed between `url(` and what it names. */
const URL_LOOKAHEAD = 64;

/** Markup that has no place in a picture. The check is deliberately blunt: a false alarm costs one icon, a miss costs the panel. */
const ACTIVE_ELEMENTS = new Set([
	"script",
	"foreignobject",
	"iframe",
	"embed",
	"object",
	"audio",
	"video",
	"animate",
	"animatemotion",
	"animatetransform",
	"set",
	"handler",
	"listener",
]);
const LONGEST_ELEMENT = 16;

/** `<script`, `< svg:script`, ...: the name after `<` (blanks and one `prefix:` allowed) is an active element. `low` is lower case. */
function hasActiveElement(low: string): boolean {
	for (let at = low.indexOf("<"); at !== -1; at = low.indexOf("<", at + 1)) {
		const i = skipBlanks(low, at + 1);
		let j = i;
		while (isNameChar(low.charAt(j))) j++;
		const start = low.charAt(j) === ":" ? j + 1 : i;
		let end = start;
		while (end - start <= LONGEST_ELEMENT && isWordChar(low.charAt(end))) end++;
		if (
			end - start <= LONGEST_ELEMENT &&
			ACTIVE_ELEMENTS.has(low.slice(start, end))
		)
			return true;
	}
	return false;
}

/** An attribute `onxxx =` after a blank, a quote or a slash, in any spelling an attribute can take. */
function hasEventHandler(low: string): boolean {
	for (let at = low.indexOf("on"); at !== -1; at = low.indexOf("on", at + 2)) {
		const prev = low.charAt(at - 1);
		if (!(prev === '"' || prev === "'" || prev === "/" || isBlank(prev)))
			continue;
		let end = at + 2;
		while (isLetter(low.charAt(end))) end++;
		if (end === at + 2) continue;
		if (low.charAt(skipBlanks(low, end)) === "=") return true;
	}
	return false;
}

/** Scripts, imports and animations in any place text can hide them (`javascript :`, `expression (`, `data: text`). */
function hasActiveText(low: string): boolean {
	if (low.includes("@import") || low.includes("@keyframes")) return true;
	for (const [word, next] of [
		["javascript", ":"],
		["vbscript", ":"],
		["expression", "("],
		["animation", ":"],
	] as const) {
		for (
			let at = low.indexOf(word);
			at !== -1;
			at = low.indexOf(word, at + word.length)
		)
			if (low.charAt(skipBlanks(low, at + word.length)) === next) return true;
	}
	for (
		let at = low.indexOf("data");
		at !== -1;
		at = low.indexOf("data", at + 4)
	) {
		const colon = skipBlanks(low, at + 4);
		if (
			low.charAt(colon) === ":" &&
			low.startsWith("text", skipBlanks(low, colon + 1))
		)
			return true;
	}
	return false;
}

/** A link a picture may have: inside itself (`#id`) or an inline raster picture. */
function linkIsInside(value: string): boolean {
	const v = value.trimStart();
	return (
		v.startsWith("#") ||
		/^data:image\/(?:png|jpe?g|gif|webp);base64,/.test(v.slice(0, 40))
	);
}

/** Any `href=` / `xlink:href=` whose value is not allowed (an unclosed quote counts). Moves past every value it reads. */
function hasLinkOutside(low: string): boolean {
	let from = 0;
	for (
		let at = low.indexOf("href");
		at !== -1;
		at = low.indexOf("href", from)
	) {
		from = at + 4;
		const prev = low.charAt(at - 1);
		if (
			!(
				prev === ":" ||
				prev === '"' ||
				prev === "'" ||
				prev === "/" ||
				isBlank(prev)
			)
		)
			continue;
		let i = skipBlanks(low, from);
		if (low.charAt(i) !== "=") continue;
		i = skipBlanks(low, i + 1);
		const quote = low.charAt(i);
		let value: string;
		if (quote === '"' || quote === "'") {
			const close = low.indexOf(quote, i + 1);
			if (close === -1) return true;
			value = low.slice(i + 1, close);
			from = close + 1;
		} else {
			let j = i;
			while (j < low.length && !isBlank(low.charAt(j)) && low.charAt(j) !== ">")
				j++;
			value = low.slice(i, j);
			from = j;
		}
		if (!linkIsInside(value)) return true;
	}
	return false;
}

/** `url(` must be followed (after blanks and quotes, for a bounded stretch) by `#id`. */
function hasUrlOutside(low: string): boolean {
	for (
		let at = low.indexOf("url(");
		at !== -1;
		at = low.indexOf("url(", at + 4)
	) {
		let i = at + 4;
		const stop = Math.min(low.length, i + URL_LOOKAHEAD);
		while (
			i < stop &&
			(isBlank(low.charAt(i)) || low.charAt(i) === '"' || low.charAt(i) === "'")
		)
			i++;
		if (low.charAt(i) !== "#") return true;
	}
	return false;
}

const UTF8_NAMES = new Set(["utf-8", "utf8", "us-ascii", "ascii"]);

/**
 * The text is decoded as UTF-8 here and by a browser from the XML declaration: another encoding could spell a tag in a way
 * these checks do not see (ISO-2022-JP escapes), so only UTF-8 and ASCII are accepted. `decl` is the declaration, lower
 * case, at most `MAX_DECLARATION` characters. An `encoding` that has no name after it is refused too (fail closed).
 */
function declarationProblem(decl: string): string | null {
	for (
		let at = decl.indexOf("encoding");
		at !== -1;
		at = decl.indexOf("encoding", at + 8)
	) {
		if (!isBlank(decl.charAt(at - 1))) continue;
		let i = skipBlanks(decl, at + 8);
		if (decl.charAt(i) !== "=") return "An SVG with a broken XML declaration";
		i = skipBlanks(decl, i + 1);
		if (decl.charAt(i) === '"' || decl.charAt(i) === "'") i++;
		const start = i;
		while (isNameChar(decl.charAt(i))) i++;
		if (!UTF8_NAMES.has(decl.slice(start, i)))
			return "An SVG that is not UTF-8";
	}
	return null;
}

function inspectSvg(buf: Buffer): IconInspection {
	if (buf.includes(0)) return refuse("Not a text file");
	let text = buf.toString("utf8");
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	const lower = asciiLower(text);
	// Prolog: whitespace, an XML declaration, comments and a doctype WITHOUT an internal subset (entities are a bomb).
	let pos = 0;
	for (let items = 0; ; items++) {
		pos = skipBlanks(text, pos);
		let end: number;
		if (lower.startsWith("<?xml", pos)) {
			const gt = lower.indexOf(">", pos);
			if (gt === -1 || lower.charAt(gt - 1) !== "?") break;
			if (gt - pos >= MAX_DECLARATION)
				return refuse("An SVG with a long XML declaration");
			const problem = declarationProblem(lower.slice(pos, gt));
			if (problem) return refuse(problem);
			end = gt + 1;
		} else if (lower.startsWith("<!--", pos)) {
			const close = lower.indexOf("-->", pos + 4);
			if (close === -1) break;
			end = close + 3;
		} else if (lower.startsWith("<!doctype", pos)) {
			const name = skipBlanks(lower, pos + 9);
			if (name === pos + 9 || !lower.startsWith("svg", name)) break;
			const gt = lower.indexOf(">", name + 3);
			const bracket = lower.indexOf("[", name + 3);
			if (gt === -1 || (bracket !== -1 && bracket < gt)) break;
			end = gt + 1;
		} else break;
		if (items >= MAX_PROLOG_ITEMS) return refuse("An SVG with a long prolog");
		pos = end;
	}
	const low = lower.slice(pos);
	if (!low.startsWith("<svg")) return refuse("Not an SVG picture");
	const afterName = low.charAt(4);
	if (!(isBlank(afterName) || afterName === ">" || afterName === "/"))
		return refuse("Not an SVG picture");
	if (low.includes("<!entity") || low.includes("<!doctype"))
		return refuse("An SVG with a doctype");
	if (hasActiveElement(low)) return refuse("An SVG with active content");
	// CSS spells `@import` and `url(` with escapes (`@\69mport`); no real icon needs a backslash.
	if (low.includes("\\")) return refuse("An SVG with escapes");
	if (hasEventHandler(low)) return refuse("An SVG with event handlers");
	if (hasActiveText(low)) return refuse("An SVG with active content");
	if (hasLinkOutside(low)) return refuse("An SVG that links outside itself");
	if (hasUrlOutside(low))
		return refuse("An SVG that loads from outside itself");
	return accept("svg");
}

/**
 * Which picture these bytes are, or why they are refused. The type is read from the first bytes (an `.png` name or an
 * `image/png` label decide nothing); HTML, scripts and everything unknown are refused.
 */
export function inspectIcon(buf: Buffer): IconInspection {
	if (buf.length === 0) return refuse("Empty");
	if (buf.length > DESKTOP_ICON.MAX_BYTES) return refuse("Too large");
	if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return inspectPng(buf);
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
		return inspectJpeg(buf);
	const head = buf.toString("latin1", 0, 6);
	if (head === "GIF87a" || head === "GIF89a") return inspectGif(buf);
	if (
		buf.toString("latin1", 0, 4) === "RIFF" &&
		buf.toString("latin1", 8, 12) === "WEBP"
	)
		return inspectWebpIcon(buf);
	if (buf.length >= 4 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1)
		return inspectIco(buf);
	// Text: only an SVG is accepted, and only if it has no active content (`trimStart` also drops a byte order mark).
	if (buf.toString("utf8", 0, 512).trimStart().startsWith("<"))
		return inspectSvg(buf);
	return refuse("Not a picture");
}

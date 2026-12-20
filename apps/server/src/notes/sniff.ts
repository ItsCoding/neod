import { NOTES_FILE_LIMITS } from "@neo/shared";

// What an attachment is, judged from its first bytes (never from the name or the type the client claims), and the
// cleaning of the display name. Only plain images are ever served inline; everything else is a download.

/** How many leading bytes the upload keeps for `sniffFile`. */
export const SNIFF_BYTES = 8192;

export interface Sniffed {
	mime: string;
	/** The extension the file is known by (used to fix a download name). */
	ext: string;
	/** The extension of the file on disk: SVG and HTML are stored as `.txt` so nothing serves them as a page. */
	storedExt: string;
	/** An image the browser may show inline from our origin. */
	inline: boolean;
}

const image = (mime: string, ext: string): Sniffed => ({
	mime,
	ext,
	storedExt: ext,
	inline: true,
});
const download = (mime: string, ext: string, storedExt = ext): Sniffed => ({
	mime,
	ext,
	storedExt,
	inline: false,
});

const startsWith = (head: Buffer, ...sig: number[]): boolean =>
	head.length >= sig.length && sig.every((b, i) => head[i] === b);
const asciiAt = (head: Buffer, at: number, text: string): boolean =>
	head.length >= at + text.length &&
	head.toString("latin1", at, at + text.length) === text;

/** The only types ever served inline, and the extension a download of each is named with. */
const INLINE_EXT: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/x-icon": "ico",
};
const DOWNLOAD_EXT: Record<string, string> = {
	"application/pdf": "pdf",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"application/zip": "zip",
	"text/plain": "txt",
	"text/html": "html",
	"image/svg+xml": "svg",
};

/** True for the images the browser may show inline; the stored type is judged again on every read. */
export const isInlineMime = (mime: string): boolean =>
	Object.hasOwn(INLINE_EXT, mime);

/** The extension of a stored type, or null for a type neo does not store. */
export const extForMime = (mime: string): string | null =>
	INLINE_EXT[mime] ?? DOWNLOAD_EXT[mime] ?? null;

const decoder = new TextDecoder("utf-8", { fatal: true });

function decodeText(head: Buffer, truncated: boolean): string | null {
	for (let cut = 0; cut <= (truncated ? 3 : 0); cut++) {
		try {
			return decoder.decode(head.subarray(0, head.length - cut));
		} catch {
			// try again with the last partial character removed
		}
	}
	return null;
}

const SPACE = /\s/;
const skipSpace = (s: string, from: number): number => {
	let i = from;
	while (i < s.length && SPACE.test(s.charAt(i))) i++;
	return i;
};
const hasAt = (s: string, at: number, lowerText: string): boolean =>
	s.slice(at, at + lowerText.length).toLowerCase() === lowerText;

/**
 * True when the text opens like an SVG document: optional whitespace, an XML declaration, comments, a `svg` doctype, then
 * the `<svg` tag. Written as a scan with `indexOf`, one pass from left to right: the one-regex form of this backtracked
 * exponentially on a run of `--><!--` (the comments loop could split that run in too many ways), and the text is chosen
 * by whoever uploads it.
 */
function startsLikeSvg(s: string): boolean {
	let i = skipSpace(s, 0);
	if (hasAt(s, i, "<?xml")) {
		const end = s.indexOf(">", i + 5);
		if (end < i + 6 || s.charAt(end - 1) !== "?") return false;
		i = skipSpace(s, end + 1);
	}
	while (hasAt(s, i, "<!--")) {
		const end = s.indexOf("-->", i + 4);
		if (end < 0) return false;
		i = skipSpace(s, end + 3);
	}
	if (hasAt(s, i, "<!doctype svg")) {
		const end = s.indexOf(">", i + 13);
		if (end < 0) return false;
		i = skipSpace(s, end + 1);
	}
	return hasAt(s, i, "<svg") && /[\s>/]/.test(s.charAt(i + 4));
}

const HTML_MARK =
	/<!doctype html|<(?:html|head|body|script|iframe|object|embed|meta|link|style|form|base)[\s>/]/i;
const SVG_ANY = /<svg[\s>/]/i;

/**
 * `head`: the first bytes of the file (at most `SNIFF_BYTES`; `truncated` says the file is longer). Returns null for a
 * type that is not accepted (executables, scripts with control bytes, unknown binaries, an empty file).
 */
export function sniffFile(head: Buffer, truncated: boolean): Sniffed | null {
	if (head.length === 0) return null;
	if (startsWith(head, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
		return image("image/png", "png");
	if (startsWith(head, 0xff, 0xd8, 0xff)) return image("image/jpeg", "jpg");
	if (asciiAt(head, 0, "GIF87a") || asciiAt(head, 0, "GIF89a"))
		return image("image/gif", "gif");
	if (asciiAt(head, 0, "RIFF") && asciiAt(head, 8, "WEBP"))
		return image("image/webp", "webp");
	if (startsWith(head, 0, 0, 1, 0) && head.length >= 22) {
		const count = head.readUInt16LE(4);
		if (count >= 1 && count <= 256) return image("image/x-icon", "ico");
	}
	if (asciiAt(head, 0, "%PDF-")) return download("application/pdf", "pdf");
	if (asciiAt(head, 4, "ftyp") && head.length >= 12)
		return download("video/mp4", "mp4");
	if (startsWith(head, 0x1a, 0x45, 0xdf, 0xa3))
		return download("video/webm", "webm");
	if (startsWith(head, 0x50, 0x4b, 0x03, 0x04))
		return download("application/zip", "zip");

	// Text: no NUL, valid UTF-8, no control characters other than tab, line feed, form feed and carriage return.
	if (head.includes(0)) return null;
	const text = decodeText(head, truncated);
	if (text === null) return null;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if ((c < 0x20 && c !== 9 && c !== 10 && c !== 12 && c !== 13) || c === 0x7f)
			return null;
	}
	const sample = text.replace(/^﻿/, "").slice(0, 2048);
	if (startsLikeSvg(sample)) return download("image/svg+xml", "svg", "txt");
	if (HTML_MARK.test(sample)) return download("text/html", "html", "txt");
	if (SVG_ANY.test(sample)) return download("image/svg+xml", "svg", "txt");
	return download("text/plain", "txt");
}

const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Control characters, soft hyphen, bidirectional controls, zero-width characters, line and paragraph separators, BOM. */
export function isUnsafeChar(code: number): boolean {
	return (
		code <= 0x1f ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0xad ||
		code === 0x61c ||
		(code >= 0x200b && code <= 0x200f) ||
		(code >= 0x2028 && code <= 0x202e) ||
		(code >= 0x2060 && code <= 0x2064) ||
		(code >= 0x2066 && code <= 0x2069) ||
		code === 0xfeff
	);
}

export function stripUnsafe(text: string): string {
	let out = "";
	for (const ch of text) if (!isUnsafeChar(ch.codePointAt(0) ?? 0)) out += ch;
	return out;
}

/**
 * The display name of an upload: the last path part, no control, bidirectional or zero-width characters, no characters
 * Windows refuses, no leading dot, at most 120 characters (the extension is kept). Never used as a path on disk.
 */
export function cleanFileName(raw: string): string {
	let name = raw.normalize("NFC").replace(/\t/g, " ");
	name = stripUnsafe(name);
	const parts = name.split(/[\\/]/);
	name = parts[parts.length - 1] ?? "";
	name = name
		.replace(/[<>:"|?*]/g, "_")
		.replace(/\s+/g, " ")
		.trim();
	// Dots and whitespace off both ends. A scan, not `/[.\s]+$/`: that regex retries from every start of a long run of
	// dots and spaces and goes quadratic on a name made of them.
	const trimmable = (ch: string) => ch === "." || SPACE.test(ch);
	const tidy = (s: string) => {
		let from = 0;
		let to = s.length;
		while (from < to && trimmable(s.charAt(from))) from++;
		while (to > from && trimmable(s.charAt(to - 1))) to--;
		return s.slice(from, to);
	};
	name = tidy(name);
	if (name === "") return "file";
	if (RESERVED.test(name)) name = `_${name}`;
	const max = NOTES_FILE_LIMITS.maxNameLength;
	const chars = [...name];
	if (chars.length > max) {
		const ext = /\.[A-Za-z0-9]{1,16}$/.exec(name)?.[0] ?? "";
		const stem = chars.slice(0, max - [...ext].length).join("");
		name = tidy(stem) === "" ? chars.slice(0, max).join("") : tidy(stem) + ext;
	}
	return name === "" ? "file" : name;
}

/** The `X-File-Name` header (percent-encoded by the browser) as text; "" when absent or not a single value. */
export function decodeNameHeader(value: string | string[] | undefined): string {
	if (typeof value !== "string") return "";
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

const EXT_ALIASES: Record<string, string[]> = {
	jpg: ["jpg", "jpeg", "jpe"],
	txt: ["txt", "md", "csv", "tsv", "log", "json", "yaml", "yml"],
	mp4: ["mp4", "m4v"],
};

/** The name a download gets: the display name, with the sniffed extension added when it does not already end in one. */
export function downloadName(display: string, ext: string): string {
	const lower = display.toLowerCase();
	const allowed = EXT_ALIASES[ext] ?? [ext];
	return allowed.some((e) => lower.endsWith(`.${e}`))
		? display
		: `${display}.${ext}`;
}

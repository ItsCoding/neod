import type { Readable } from "node:stream";
import { DropError } from "./errors.js";

// A streaming reader for multipart/form-data (RFC 7578), for the one endpoint that takes it: the inbox of the iPhone Shortcut.
// A part's body is handed out piece by piece and never held whole, so a file of 2 GB costs a few kilobytes of memory. Only what a
// hostile client could make large is bounded here: the header block of a part, the number of parts and the length of the boundary.
// What a part may hold (a text field's size, a file's size) is the caller's to bound as the pieces arrive.

export interface PartHeaders {
	/** The form field's name. */
	name: string;
	/** The file name the client gave, as sent (not yet made safe); undefined for a plain field. */
	filename: string | undefined;
	contentType: string | undefined;
}

export interface Part extends PartHeaders {
	/** The part's bytes. Read it to the end (or leave it: the next part drains what is left). Can be read once. */
	body: AsyncIterable<Buffer>;
}

export interface MultipartLimits {
	/** The header block of one part (default 8 KiB). */
	maxHeaderBytes?: number;
	/** The parts of the whole body (default 200). */
	maxParts?: number;
}

const bad = (message: string) => new DropError("bad-input", message);

/** The boundary of a `multipart/form-data` content type, or undefined when the type is something else or the boundary is not valid. */
export function boundaryOf(
	contentType: string | undefined,
): string | undefined {
	if (!contentType) return undefined;
	const match = /^multipart\/form-data\s*;(.*)$/is.exec(contentType.trim());
	if (!match) return undefined;
	const param =
		/(?:^|;)\s*boundary\s*=\s*(?:"([^"]{1,70})"|([^\s;"]{1,70}))\s*(?:;|$)/i.exec(
			match[1] ?? "",
		);
	const boundary = param?.[1] ?? param?.[2];
	// RFC 2046: 1 to 70 characters of a small set, not ending in a space.
	return boundary &&
		/^[0-9A-Za-z'()+_,\-./:=? ]{1,70}$/.test(boundary) &&
		!boundary.endsWith(" ")
		? boundary
		: undefined;
}

/** `name` and `filename` of a Content-Disposition value (quoted or plain, `filename*` with UTF-8 percent-encoding). */
export function parseDisposition(value: string): {
	name: string | undefined;
	filename: string | undefined;
} {
	const out: { name?: string; filename?: string; extended?: string } = {};
	const re = /;\s*([A-Za-z0-9*_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]*))/g;
	for (let m = re.exec(value); m; m = re.exec(value)) {
		const key = (m[1] ?? "").toLowerCase();
		const raw =
			// Only `\"` and `\\` are escapes (curl writes them); any other backslash is the file name's own (a Windows path).
			m[2] !== undefined ? m[2].replace(/\\(["\\])/g, "$1") : (m[3] ?? "");
		if (key === "name") out.name = raw;
		else if (key === "filename") out.filename = raw;
		else if (key === "filename*") {
			const ext = /^utf-8''(.*)$/i.exec(raw);
			if (ext) {
				try {
					out.extended = decodeURIComponent(ext[1] ?? "");
				} catch {
					// A broken escape: the plain filename, if any, stays.
				}
			}
		}
	}
	return { name: out.name, filename: out.extended ?? out.filename };
}

/** Pulls bytes from the request stream into the one buffer the parser works on. */
class Source {
	buf: Buffer = Buffer.alloc(0);
	private readonly iterator: AsyncIterator<Buffer | string>;
	private over = false;

	constructor(stream: Readable) {
		this.iterator = stream[Symbol.asyncIterator]() as AsyncIterator<
			Buffer | string
		>;
	}

	/** Adds the next piece; false when the stream is over. */
	async fill(): Promise<boolean> {
		if (this.over) return false;
		const next = await this.iterator.next();
		if (next.done) {
			this.over = true;
			return false;
		}
		const piece =
			typeof next.value === "string" ? Buffer.from(next.value) : next.value;
		this.buf = this.buf.length === 0 ? piece : Buffer.concat([this.buf, piece]);
		return true;
	}

	/** Fills until at least `n` bytes are there; false if the stream ends first. */
	async need(n: number): Promise<boolean> {
		while (this.buf.length < n) {
			if (!(await this.fill())) return false;
		}
		return true;
	}
}

/**
 * The parts of a multipart body, in order. The caller reads each part's `body` before asking for the next (an unread rest is
 * dropped). A body that does not follow the format, is cut short, or goes past a limit is a 400 `DropError`.
 */
export async function* readParts(
	stream: Readable,
	boundary: string,
	limits: MultipartLimits = {},
): AsyncGenerator<Part> {
	const maxHeader = limits.maxHeaderBytes ?? 8192;
	const maxParts = limits.maxParts ?? 200;
	const source = new Source(stream);
	const dash = Buffer.from(`--${boundary}`);
	const separator = Buffer.from(`\r\n--${boundary}`);

	// The preamble: anything before the first delimiter (which is at the very start or follows a line break) is ignored.
	for (;;) {
		const at = delimiterAt(source.buf, dash);
		if (at >= 0) {
			source.buf = source.buf.subarray(at + dash.length);
			break;
		}
		// Keep only a tail that could be the start of the delimiter.
		const keep = dash.length + 1;
		if (source.buf.length > keep) {
			source.buf = source.buf.subarray(source.buf.length - keep);
		}
		if (!(await source.fill())) throw bad("The upload is not a multipart body");
	}

	let count = 0;
	for (;;) {
		// After a delimiter: `--` ends the body; padding and a line break start a part.
		if (!(await source.need(2))) throw bad("The upload ended early");
		if (source.buf[0] === 0x2d && source.buf[1] === 0x2d) return;
		await skipLineEnd(source);
		const headerText = await readHeaderBlock(source, maxHeader);
		if (++count > maxParts) throw bad("Too many parts");
		const headers = parseHeaders(headerText);
		const disposition = headers.get("content-disposition");
		if (!disposition || !/^\s*form-data\s*(;|$)/i.test(disposition)) {
			throw bad("A part has no form-data disposition");
		}
		const { name, filename } = parseDisposition(disposition);
		if (name === undefined) throw bad("A part has no name");

		let finished = false;
		let started = false;
		async function* body(): AsyncGenerator<Buffer> {
			started = true;
			// A client that leaves out the line break of an empty body: the delimiter follows the header block at once.
			if (!(await source.need(dash.length))) {
				throw bad("The upload ended inside a part");
			}
			if (source.buf.subarray(0, dash.length).equals(dash)) {
				source.buf = source.buf.subarray(dash.length);
				finished = true;
				return;
			}
			for (;;) {
				const at = source.buf.indexOf(separator);
				if (at >= 0) {
					if (at > 0) yield source.buf.subarray(0, at);
					source.buf = source.buf.subarray(at + separator.length);
					finished = true;
					return;
				}
				// Everything but a tail that might be the start of the separator is part of the body.
				const safe = source.buf.length - (separator.length - 1);
				if (safe > 0) {
					const piece = source.buf.subarray(0, safe);
					source.buf = source.buf.subarray(safe);
					yield piece;
				}
				if (!(await source.fill())) throw bad("The upload ended inside a part");
			}
		}
		const iterable = body();
		yield {
			name,
			filename,
			contentType: headers.get("content-type"),
			body: iterable,
		};
		// The caller may have left the rest unread: drop it so the next part starts in the right place.
		if (!finished) {
			if (started) {
				// A body the caller began and abandoned cannot be resumed from outside; end the whole read.
				throw bad("A part was not read to its end");
			}
			for await (const piece of iterable) void piece;
		}
	}
}

/** Where `delimiter` is in `buf` at the very start or right after a line break (the index of the delimiter itself), or -1. */
function delimiterAt(buf: Buffer, delimiter: Buffer): number {
	if (buf.subarray(0, delimiter.length).equals(delimiter)) return 0;
	const at = buf.indexOf(Buffer.concat([Buffer.from("\r\n"), delimiter]));
	return at < 0 ? -1 : at + 2;
}

/** Moves past the rest of the delimiter line: optional spaces or tabs, then CRLF. */
async function skipLineEnd(source: Source): Promise<void> {
	for (;;) {
		const at = source.buf.indexOf("\r\n");
		if (at >= 0) {
			if (!/^[ \t]*$/.test(source.buf.subarray(0, at).toString("latin1"))) {
				throw bad("Bad multipart delimiter line");
			}
			source.buf = source.buf.subarray(at + 2);
			return;
		}
		if (source.buf.length > 64) throw bad("Bad multipart delimiter line");
		if (!(await source.fill())) throw bad("The upload ended early");
	}
}

/** The header block of a part (up to its blank line), consumed from the buffer. An empty block is an empty string. */
async function readHeaderBlock(source: Source, max: number): Promise<string> {
	for (;;) {
		if (
			source.buf.length >= 2 &&
			source.buf[0] === 0x0d &&
			source.buf[1] === 0x0a
		) {
			source.buf = source.buf.subarray(2);
			return "";
		}
		const at = source.buf.indexOf("\r\n\r\n");
		if (at >= 0) {
			if (at > max) throw bad("A part has too large a header");
			const text = source.buf.subarray(0, at).toString("utf8");
			source.buf = source.buf.subarray(at + 4);
			return text;
		}
		if (source.buf.length > max) throw bad("A part has too large a header");
		if (!(await source.fill())) throw bad("The upload ended inside a header");
	}
}

function parseHeaders(text: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of text.split("\r\n")) {
		if (line === "") continue;
		const colon = line.indexOf(":");
		if (colon < 1) throw bad("A part has a bad header");
		out.set(
			line.slice(0, colon).trim().toLowerCase(),
			line.slice(colon + 1).trim(),
		);
	}
	return out;
}

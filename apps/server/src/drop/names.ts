import { shownName } from "@neo/shared";
import { DropError } from "./errors.js";

// Names and relative paths of Drop items: what a guest or a device may call a file. Pure functions; every refusal is a
// `DropError("bad-input")`. The result is NFC, so two spellings of one name are one name.

/** A segment is at most this many bytes in UTF-8 (the limit of every file system neo writes to). */
export const SEGMENT_MAX_BYTES = 255;
export const SEGMENTS_MAX = 32;

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

const bad = (message: string) => new DropError("bad-input", message);

function checkSegment(segment: string): void {
	if (segment === "") throw bad("A name must not be empty");
	if (segment === "." || segment === "..")
		throw bad("A name must not be . or ..");
	if (CONTROL.test(segment))
		throw bad("A name must not contain control characters");
	if (Buffer.byteLength(segment, "utf8") > SEGMENT_MAX_BYTES)
		throw bad("A name is too long");
	if (/[. ]$/.test(segment))
		throw bad("A name must not end with a dot or a space");
	// `CON.txt` is a device on Windows as well as `CON`.
	if (WINDOWS_DEVICE.test(segment.split(".")[0] ?? ""))
		throw bad("That name is reserved on Windows");
}

function prepare(raw: string): string {
	if (typeof raw !== "string" || raw === "")
		throw bad("A name must not be empty");
	if (raw.includes("\\")) throw bad("A name must not contain a backslash");
	if (raw.startsWith("/")) throw bad("A path must be relative");
	return shownName(raw.normalize("NFC"));
}

/** One file or folder name: no slash, none of the refused characters. */
export function normaliseName(raw: string): string {
	const name = prepare(raw);
	if (name.includes("/")) throw bad("A name must not contain a slash");
	checkSegment(name);
	return name;
}

/**
 * A name for a file whose name a client sent without caring (the Shortcut on an iPhone): it never throws. The directory part is
 * dropped, characters a file system refuses go, a reserved or empty name gets a safe one. `normaliseName` of the result passes.
 */
export function sanitiseName(raw: string): string {
	const last =
		String(raw ?? "")
			.split(/[\\/]/)
			.pop() ?? "";
	let name = shownName(last.normalize("NFC"))
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters have no place in a name
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
		.replace(/[. ]+$/, "")
		.trim();
	if (name === "" || name === "." || name === "..") name = "file";
	if (WINDOWS_DEVICE.test(name.split(".")[0] ?? "")) name = `_${name}`;
	// Cut at 255 bytes without splitting a character.
	while (Buffer.byteLength(name, "utf8") > SEGMENT_MAX_BYTES) {
		name = Array.from(name).slice(0, -1).join("");
	}
	return name.replace(/[. ]+$/, "") || "file";
}

/** The names an archive has so far, and for a name that came more than once the number that is tried next. */
export interface TakenNames {
	names: Set<string>;
	next: Map<string, number>;
}
export const takenNames = (): TakenNames => ({
	names: new Set(),
	next: new Map(),
});

/**
 * `name`, or `name (2)`, `name (3)` before its ending when it is taken. Two names that differ in case alone are one name: the
 * guest may unpack on Windows or a Mac. `taken` gets the answer, and remembers how far it counted: thousands of files of one
 * name are not counted from the start each time.
 */
export function freeName(name: string, taken: TakenNames): string {
	const key = (n: string) => n.normalize("NFC").toLowerCase();
	const dot = name.lastIndexOf(".");
	const end = dot > 0 ? name.slice(dot) : "";
	const stem = Array.from(dot > 0 ? name.slice(0, dot) : name);
	let free = name;
	let n = taken.next.get(key(name)) ?? 2;
	while (taken.names.has(key(free))) {
		const rest = ` (${n++})${end}`;
		// the number must fit too, and no character is split
		while (
			stem.length > 1 &&
			Buffer.byteLength(stem.join("") + rest, "utf8") > SEGMENT_MAX_BYTES
		)
			stem.pop();
		free = stem.join("") + rest;
	}
	if (free !== name) taken.next.set(key(name), n);
	taken.names.add(key(free));
	return free;
}

/** The relative path of a file inside an uploaded folder: `a/b/c.txt`, at most 32 segments, every one a valid name. */
export function normaliseRelPath(raw: string): string {
	const path = prepare(raw);
	const segments = path.split("/");
	if (segments.length > SEGMENTS_MAX) throw bad("That path is too deep");
	for (const segment of segments) checkSegment(segment);
	return segments.join("/");
}

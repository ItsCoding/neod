// What neo and the confined Drop file process (`neo-drop-files`) agree on: the two trees, the path rules, the error codes.
// Node modules only and no neo imports: this file is loaded by the file process, which must stay small.

/** The two folders the file process can see: the Drop root (`items/<id>/...`) and the staging folder (`<uploadId>/files/...`). */
export type Tree = "root" | "staging";
export const TREES: readonly Tree[] = ["root", "staging"];

export const MAX_PATH_BYTES = 4096;
export const MAX_COMPONENT_BYTES = 255;
/** The folders of a tree are made 0700 and its files 0600. */
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
/** How deep `walk` and `copyTree` go (deeper folders are left out and counted). */
export const MAX_DEPTH = 64;

/** An error the file process answers with. `code` is an errno name, or one of the codes below. */
export class FilesError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(code: string, message: string, status = statusOf(code)) {
		super(message);
		this.name = "FilesError";
		this.code = code;
		this.status = status;
	}
}

/** A path that breaks the rules (absolute, `..`, NUL, too long). */
export const BAD_PATH = "EBADPATH";
/** Something that exists but is not a regular file where one was asked for. */
export const NOT_A_FILE = "ENOTFILE";
/** The request itself is malformed (JSON, a missing field). */
export const BAD_REQUEST = "EBADREQUEST";

export function statusOf(code: string): number {
	switch (code) {
		case "ENOENT":
			return 404;
		case "EEXIST":
		case "ENOTEMPTY":
			return 409;
		case "ELOOP":
		case "ENOTDIR":
		case "EISDIR":
		case "EACCES":
		case "EPERM":
		case "EROFS":
		case NOT_A_FILE:
			return 403;
		case "ENOSPC":
		case "EDQUOT":
			return 507;
		case "EFBIG":
			return 413;
		case BAD_PATH:
		case BAD_REQUEST:
		case "EINVAL":
			return 400;
		default:
			return 500;
	}
}

/**
 * The parts of a path relative to a tree. Refused: a path that is not a string, has a NUL byte, is absolute, has an empty, `.` or
 * `..` part, a part over 255 bytes, or is over 4096 bytes in all. `""` is the tree itself and only passes where `allowEmpty`.
 */
export function pathParts(path: unknown, allowEmpty = false): string[] {
	if (typeof path !== "string") {
		throw new FilesError(BAD_PATH, "Bad path");
	}
	if (path === "") {
		if (allowEmpty) return [];
		throw new FilesError(BAD_PATH, "Bad path");
	}
	if (
		path.includes("\0") ||
		path.startsWith("/") ||
		Buffer.byteLength(path) > MAX_PATH_BYTES
	) {
		throw new FilesError(BAD_PATH, "Bad path");
	}
	const parts = path.split("/");
	for (const part of parts) {
		if (
			part === "" ||
			part === "." ||
			part === ".." ||
			Buffer.byteLength(part) > MAX_COMPONENT_BYTES
		) {
			throw new FilesError(BAD_PATH, "Bad path");
		}
	}
	return parts;
}

export type EntryType = "file" | "dir" | "symlink" | "other";

export interface StatReply {
	type: EntryType;
	size: number;
	mtimeMs: number;
	dev: number;
	ino: number;
}

export interface ListEntry {
	name: string;
	type: EntryType;
	size: number;
	mtimeMs: number;
}

export interface WalkEntry {
	/** Relative to the walked folder, `/` between the parts, no trailing slash. */
	path: string;
	type: "file" | "dir";
	size: number;
	mtimeMs: number;
}

/** One file of an upload: its path below the upload's `files` folder and its size. */
export interface SlotSpec {
	path: string;
	size: number;
}

export interface HealthReply {
	ok: true;
	/** `dev:ino` of the two tree folders as the process sees them. */
	root: string;
	staging: string;
}

export const idOf = (info: { dev: number | bigint; ino: number | bigint }) =>
	`${info.dev}:${info.ino}`;

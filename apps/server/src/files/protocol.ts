// The wire format between the server and the file helper (helper-main.ts), which runs as the login user. This file and
// everything the helper imports use node: modules only: the helper starts in a fresh `node` per call and must not load zod.
//
// One call is one process: the first line on its stdin is the request (JSON), then the request's body bytes follow (a
// file being saved or uploaded). The helper answers with one header line on stdout, `NEOFILES1 <json>`, then the
// response's body bytes (a file being read or downloaded). Lines before the header line are ignored: a login shell that
// prints a banner cannot break the framing.

export const HEADER_MARK = "NEOFILES1 ";

export type FsErrorCode =
	| "NOT_FOUND"
	| "PERMISSION"
	| "EXISTS"
	| "NOT_EMPTY"
	| "NOT_DIR"
	| "IS_DIR"
	| "INVALID"
	| "TOO_LARGE"
	| "CROSS_DEVICE"
	| "NO_SPACE"
	| "READ_ONLY"
	| "LOOP"
	| "INCOMPLETE"
	| "IO"
	/** The place cannot do this (the files of a saved server cannot be zipped, searched, ...). */
	| "UNSUPPORTED";

export class FsError extends Error {
	// No parameter property: Node 26 only strips types, and the helper is sent to the machines as TypeScript source in tests.
	readonly code: FsErrorCode;

	constructor(code: FsErrorCode, message: string) {
		super(message);
		this.code = code;
		this.name = "FsError";
	}
}

/**
 * What every request may carry: a folder (absolute, normalised) that this one request is confined to. The helper treats it like
 * a served folder of the roots helper: every path of the request must be in it, and a link may not lead out of it. The Assistant's
 * file tools set it to the folder of a directory stack, which the login user's helper would otherwise serve without confinement.
 */
export interface Confinement {
	confineTo?: string;
}

/** One byte range: from `start` to `end` (inclusive; null: to the end), or the last `last` bytes. */
export type ByteRange =
	{ start: number; end: number | null } | { last: number };

/**
 * Folders (NAS shares that do not answer) this request must not touch: a path in one, or one that leads there through a link,
 * is refused before anything is followed, and a listing shows such a folder or link without looking at it.
 */
export interface Avoidance {
	avoid?: string[];
}

/** A data disk of this server (Disk > Drives), and what of it the file browser leaves alone. */
export interface DiskFence {
	/** Where the disk is mounted. */
	path: string;
	/** What neod keeps there for itself: its folder and its small marker file. */
	own: string[];
	/** Why nothing of the disk can be opened now, as a sentence; null while it can. */
	away: string | null;
}

/**
 * The data disks. A path on one stays on it: a link that leads off the disk is not followed (a disk may come from another
 * computer). What neod keeps there is not opened, changed, copied or searched, whatever way a path takes to it. The place of a
 * disk that is away is an empty folder, which is not shown as if it were the disk.
 */
export interface DiskFences {
	disks?: DiskFence[];
}

export type HelperRequest = HelperOp & Confinement & Avoidance & DiskFences;

/** The paths a request names. */
export const pathsOf = (request: HelperRequest): string[] =>
	request.op === "home"
		? []
		: request.op === "resolve"
			? request.paths
			: request.op === "rename" || request.op === "copy"
				? [request.from, request.to]
				: request.op === "upload" || request.op === "archive"
					? [request.dir]
					: [request.path];

type HelperOp =
	| { op: "home" }
	/** Where each path really leads (links resolved) and what is there, without following a link into an avoided folder. */
	| { op: "resolve"; paths: string[] }
	| { op: "list"; path: string }
	| { op: "stat"; path: string }
	| { op: "read"; path: string; noFollow?: boolean }
	| {
			op: "write";
			path: string;
			token: string;
			force: boolean;
			size: number;
	  }
	/** `mode` (permission bits, 0 to 0o777) is for a folder: a private one is made 0o700. The umask still applies. */
	| { op: "create"; path: string; kind: "file" | "dir"; mode?: number }
	| { op: "rename"; from: string; to: string }
	| { op: "remove"; path: string; recursive: boolean }
	| {
			op: "upload";
			dir: string;
			name: string;
			size: number;
			overwrite: boolean;
			maxBytes: number;
	  }
	/**
	 * A file, or with `range` one part of it. The answer says how long the body is (`size`), how long the file is (`total`),
	 * where the body starts (`start`), and whether the range is in the file at all (`unsatisfiable`: then there is no body).
	 */
	| { op: "download"; path: string; range?: ByteRange }
	/**
	 * A zip of `names` (entries of the folder `dir`, folders with everything in them). The answer is the exact length first
	 * (`size`), then the archive; with `dryRun` only the answer. Links and special files are left out and counted.
	 */
	| {
			op: "archive";
			dir: string;
			names: string[];
			dryRun: boolean;
			maxEntries: number;
			maxBytes: number;
	  }
	/**
	 * A copy of a file or folder to a name that does not exist yet (never replaces anything). Links and special files are not
	 * copied, and counted. The caller keeps the request's input open until the answer comes: its end is a hang-up, and the
	 * copy then stops and takes away what it made.
	 */
	| {
			op: "copy";
			from: string;
			to: string;
			maxEntries: number;
			maxBytes: number;
	  }
	/**
	 * Unpacks the zip file `path` (docs/files-browser.md, "Zip extraction"): into a new folder named like the zip next to it
	 * (`folder`) or into the folder it is in (`here`). The answer is `{ status: "conflicts" }` (nothing written) or `{ status:
	 * "done" }`. Like `copy`, the caller keeps the request's input open until the answer comes: its end is a hang-up.
	 */
	| {
			op: "extract";
			path: string;
			target: "folder" | "here";
			onConflict: "ask" | "replace" | "skip";
			removeZip: boolean;
			maxEntries: number;
			maxBytes: number;
			maxDepth: number;
	  }
	/**
	 * The entries below the folder `path`, breadth first, as paths relative to it: `maxDepth` (1 to 4) levels and at most
	 * `maxEntries` (1 to 500) of them. A link is listed as a link and never entered. Answer: `{ entries, truncated }`.
	 */
	| { op: "tree"; path: string; maxDepth: number; maxEntries: number }
	/** What `stat` says, plus the owner and group of the entry itself (a link is not followed) as ids and, if known, names. */
	| { op: "info"; path: string }
	/**
	 * The free and the total bytes of the file system the path (a link is followed) is on, and an id of that file system (the
	 * `st_dev` of the path, as a decimal string) to tell two places apart. Answer: `{ freeBytes, totalBytes, dev }`.
	 */
	| { op: "statfs"; path: string }
	/**
	 * Everything below the folder `path`: bytes, files, folders and how many entries could not be looked at. Links are not
	 * followed and other file systems not entered. It stops at `maxEntries` (1 to 200 000) or after `budgetMs` (1 to
	 * 10 000) and then answers `complete: false`.
	 */
	| { op: "count"; path: string; maxEntries: number; budgetMs: number }
	/**
	 * A search in the text files below the folder `path` (links are not followed). `pattern` is a regular expression, or a
	 * plain text when `literal`; `glob` (or none) limits the files by their path below `path`, and `skip` names relative paths
	 * (files or subtrees) that are left out. At most `maxMatches` hits (1 to 200), each with the line before and after; a file
	 * above `maxFileBytes` (at most 2 MiB) and a binary one are not read, only counted. Answer: `{ matches, truncated,
	 * skippedLarge, skippedBinary }`.
	 */
	| {
			op: "grep";
			path: string;
			pattern: string;
			literal: boolean;
			glob: string | null;
			skip: string[];
			/** Leaves out the files whose name is an env file's (`.env`, `.env.*`, `*.env`), at any depth, and does not count them. */
			skipEnv?: boolean;
			maxMatches: number;
			maxFileBytes: number;
	  };

export type HelperHeader =
	| { ok: true; result: Record<string, unknown> }
	| { ok: false; code: FsErrorCode; message: string };

export const encodeHeader = (header: HelperHeader): string =>
	`${HEADER_MARK}${JSON.stringify(header)}\n`;

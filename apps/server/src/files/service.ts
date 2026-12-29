import { pipeline, type Readable, Transform } from "node:stream";
import { pipeline as pipelineAsync } from "node:stream/promises";
import {
	FILES,
	FILES_TRANSFERS_BUSY,
	type FileArchiveSkipped,
	type FileCopyResult,
	type FileCount,
	type FileEntry,
	type FileExtractResult,
	type FileExtractSkipReason,
	type FileFsStats,
	type FileGrepResult,
	type FileInfo,
	type FileListResult,
	type FilePlace,
	type FileReadResult,
	type FileSaveInput,
	type FileSaveResult,
	type FilesCapabilities,
	type FilesErrorCode,
	type FilesHome,
	type FileTreeResult,
	filesBusyText,
	NeoError,
	type NeoErrorCode,
} from "@neo/shared";
import { currentConfinement } from "./confinement.js";
import {
	type FilesExecutor,
	type HelperCall,
	HelperUnavailable,
	HelperUnsettled,
} from "./executor.js";
import { PathLocks } from "./locks.js";
import {
	type ByteRange,
	type DiskFence,
	type HelperHeader,
	type HelperRequest,
	pathsOf,
} from "./protocol.js";
import { isIn, type WalkEnd, type Walked } from "./walk.js";

/** A failure of the file helper: a `NeoError` that also says which kind of file system problem it was. */
export class FilesFailure extends NeoError {
	constructor(
		readonly filesCode: FilesErrorCode,
		message: string,
	) {
		super(NEO_CODE[filesCode], message);
		this.name = "FilesFailure";
	}
}

const NEO_CODE: Record<FilesErrorCode, NeoErrorCode> = {
	NOT_FOUND: "NOT_FOUND",
	PERMISSION: "FORBIDDEN",
	EXISTS: "CONFLICT",
	NOT_EMPTY: "CONFLICT",
	NOT_DIR: "INVALID",
	IS_DIR: "INVALID",
	INVALID: "INVALID",
	TOO_LARGE: "INVALID",
	CROSS_DEVICE: "INVALID",
	NO_SPACE: "INVALID",
	READ_ONLY: "INVALID",
	LOOP: "INVALID",
	INCOMPLETE: "INVALID",
	IO: "INVALID",
	UNSUPPORTED: "INVALID",
};

export const QUICK_TIMEOUT_MS = 30_000;
const EVERYTHING: FilesCapabilities = {
	zip: true,
	extract: true,
	copy: true,
	search: true,
	folderSize: true,
};
/** The group and kind of the places `home()` knows; a drive (and a plain list of shares) is a location of yours. */
const PLACE_GROUPS: Record<string, Pick<FilePlace, "group" | "kind">> = {
	home: { group: "favorites", kind: "yours" },
	host: { group: "system", kind: "neod" },
	stacks: { group: "apps", kind: "apps" },
	images: { group: "system", kind: "neod" },
};
/** Only a file read has a body worth more than this in a small call (its limit is the editor's, 2 MiB). */
const QUICK_BODY_BYTES = 64 * 1024;
/** After an upload's answer the helper has this long to be gone; it sends nothing more. */
const AFTER_ANSWER_MS = 10_000;
const UPLOAD_ANSWER_MS = 30_000;
const GRACE_MS = 2000;
/** `resolve` gives each path its own time; this is for the call as a whole. */
const RESOLVE_MS = 8000;
/** A request is one line of at most 64 KiB (helper.ts), so a long list of paths goes in several. */
const RESOLVE_BATCH_BYTES = 40 * 1024;
const WALK_ENDS = new Set<WalkEnd>([
	"dir",
	"file",
	"other",
	"missing",
	"denied",
	"avoided",
	"silent",
]);
const ARCHIVE_PLAN_MS = 60_000;
const COPY_MAX_MS = 30 * 60_000;
const MAX_QUICK = 8;
const MAX_TRANSFERS = 4;

export interface FilesServiceOptions {
	executor: FilesExecutor;
	/** Largest upload (`NEO_FILES_MAX_UPLOAD_BYTES`). */
	maxUploadBytes: number;
	/** The account the files are accessed as, for messages. */
	user: string;
	/**
	 * The places served by the neo user (shares, stacks, images), beside Home and the host that every host has. The
	 * executor sends these paths to the helper that runs as the neo user (`createRoutingExecutor`).
	 */
	places?: ReadonlyArray<Pick<FilePlace, "id" | "label" | "path">>;
	quickTimeoutMs?: number;
	/**
	 * The machine (a VM) these files are on: its name. Without it the files are the host's. A machine has one path space
	 * (its whole file system, as the login user of its terminal access), says its name in messages and takes fewer
	 * parallel calls (each one is an ssh connection).
	 */
	machine?: string;
	/** What the audit log puts in front of a path; `machine` when left out. */
	auditAs?: string;
	/**
	 * Home and `/` are taken as there without a look at each. For a machine, where every look is an ssh connection and the
	 * `home` answer has just said which folder is home.
	 */
	placesExist?: boolean;
	/** What the place can do; everything when left out. */
	capabilities?: FilesCapabilities;
	/** How long a delete may take (the quick-call limit; a saved server's walk needs longer). */
	removeTimeoutMs?: number;
	/** How long a save may take (the quick-call limit; a saved server's file goes over its uplink twice). */
	writeTimeoutMs?: number;
	/** Calls with a small answer at the same time (8; a machine's default is 4). */
	maxQuick?: number;
	/** Uploads and downloads at the same time (4; a machine's default is 2). */
	maxTransfers?: number;
	/** How long a helper may take to be gone after an upload's answer (tests shorten it). */
	afterAnswerMs?: number;
	/** How long an upload's helper has to answer once the whole body is in its hands (30 s; tests shorten it). */
	uploadAnswerMs?: number;
	/** How long a finished small call's helper may linger before it is stopped (2 s; tests shorten it). */
	graceMs?: number;
	/** How long the planning of a zip (a walk of the folders) may take before its answer; 60 s, tests shorten it. */
	archivePlanMs?: number;
	/** The longest a copy may run (30 minutes; tests shorten it). */
	copyMaxMs?: number;
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const nonNegativeInt = (value: unknown) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * What the file system allows, in characters: a name is at most 255 bytes, a path 4096. Node turns each byte that is not
 * valid UTF-8 into U+FFFD (3 bytes), so the same string may be three times as long in bytes; a machine's answer is held to that.
 */
const MAX_NAME = 255;
const MAX_PATH = 4096;
/** A message of a refusal, as the owner reads it. */
const MAX_MESSAGE = 1000;
const boundedString = (value: unknown, chars: number): value is string =>
	typeof value === "string" &&
	value.length <= chars &&
	Buffer.byteLength(value) <= 3 * chars;

/** A refusal's message from a machine: one bounded line of text, whatever it sent. */
const tidyMessage = (message: string) =>
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
	message.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, MAX_MESSAGE);

/** Bytes of a file that is not valid UTF-8 are an error here, not U+FFFD (a save would write that back). */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const READ_KINDS = new Set(["binary", "encoding", "toolarge"]);
const SKIP_REASONS = new Set(["link", "special", "macos-metadata", "name"]);
const ENTRY_TYPES = new Set(["file", "dir", "symlink", "other"]);
const LINK_KINDS = new Set(["file", "dir", "other", "broken"]);

/** The shape of a `FileEntry`, checked without building error objects (a hostile list of `{}` costs one check each). */
function wellFormedEntry(value: unknown): boolean {
	if (!isPlain(value)) return false;
	if (
		!boundedString(value.name, MAX_NAME) ||
		!ENTRY_TYPES.has(value.type as string) ||
		!nonNegativeInt(value.size) ||
		!nonNegativeInt(value.mtime) ||
		!nonNegativeInt(value.mode)
	) {
		return false;
	}
	const link = value.link;
	if (link === null) return true;
	return (
		isPlain(link) &&
		boundedString(link.target, MAX_PATH) &&
		LINK_KINDS.has(link.kind as string)
	);
}

/**
 * The data disk a request stays on from its first to its last path: the helper then serves nothing but that disk to it, so a link
 * swapped in while it works leads nowhere either. (`resolve` answers where paths lead and opens nothing.)
 */
const diskOf = (
	request: HelperRequest,
	disks: readonly DiskFence[],
): string | undefined =>
	request.op === "resolve"
		? undefined
		: disks.find(
				({ path, away }) =>
					away === null && pathsOf(request).every((named) => isIn(path, named)),
			)?.path;

/** The entries of one folder that go into a zip. */
export interface ArchiveInput {
	dir: string;
	names: string[];
}

/** What a zip holds, as the helper planned it. */
export interface ArchiveSummary {
	/** The file name the download has. */
	name: string;
	entries: number;
	/** Bytes of file data. */
	bytes: number;
	/** The length of the zip. */
	size: number;
	skipped: FileArchiveSkipped;
}

export type ArchiveDownload = Download & ArchiveSummary;

/** A file, or one range of it, to be shown in the browser. `size` is the length of `body`. */
export interface PreviewDownload extends Download {
	/** The length of the whole file. */
	total: number;
	/** Where `body` starts in the file. */
	start: number;
	/** The range that was asked for is not in the file; `body` is empty. */
	unsatisfiable: boolean;
}

export interface Download {
	size: number;
	mtime: number;
	name: string;
	/** Exactly `size` bytes, or an error at the end if the file changed on the way. */
	body: Readable;
	/** Stops the transfer. */
	abort(): void;
	/** Gives the transfer slot back; call it when the response is over. */
	done(): void;
}

/**
 * Everything the file browser does on the host, through the helper that runs as the login user. It checks nothing about
 * who may do what: the caller's gate (login, CSRF, transport rule) comes first, the kernel's permission check last.
 */
export class FilesService {
	readonly user: string;
	#machine: string | undefined;
	#auditAs: string | undefined;
	readonly #capabilities: FilesCapabilities;
	readonly #placesExist: boolean;
	readonly #removeTimeoutMs: number;
	readonly #writeTimeoutMs: number;
	readonly maxUploadBytes: number;
	readonly #executor: FilesExecutor;
	readonly #places: ReadonlyArray<Pick<FilePlace, "id" | "label" | "path">>;
	readonly #timeoutMs: number;
	readonly #maxQuick: number;
	readonly #maxTransfers: number;
	readonly #afterAnswerMs: number;
	readonly #uploadAnswerMs: number;
	readonly #graceMs: number;
	readonly #archivePlanMs: number;
	readonly #copyMaxMs: number;
	readonly #locks = new PathLocks();
	#avoided: () => string[] = () => [];
	#disks: () => DiskFence[] = () => [];
	#quick = 0;
	#transfers = 0;

	constructor(options: FilesServiceOptions) {
		this.#executor = options.executor;
		this.#places = options.places ?? [];
		this.maxUploadBytes = options.maxUploadBytes;
		this.user = options.user;
		this.#machine = options.machine;
		this.#timeoutMs = options.quickTimeoutMs ?? QUICK_TIMEOUT_MS;
		this.#auditAs = options.auditAs ?? options.machine;
		this.#capabilities = options.capabilities ?? EVERYTHING;
		this.#placesExist = options.placesExist ?? false;
		this.#removeTimeoutMs = options.removeTimeoutMs ?? this.#timeoutMs;
		this.#writeTimeoutMs = options.writeTimeoutMs ?? this.#timeoutMs;
		this.#maxQuick = options.maxQuick ?? MAX_QUICK;
		this.#maxTransfers = options.maxTransfers ?? MAX_TRANSFERS;
		this.#afterAnswerMs = options.afterAnswerMs ?? AFTER_ANSWER_MS;
		this.#uploadAnswerMs = options.uploadAnswerMs ?? UPLOAD_ANSWER_MS;
		this.#graceMs = options.graceMs ?? GRACE_MS;
		this.#archivePlanMs = options.archivePlanMs ?? ARCHIVE_PLAN_MS;
		this.#copyMaxMs = options.copyMaxMs ?? COPY_MAX_MS;
	}

	// Reads

	/** The machine these files are on; undefined for the host. */
	get machine(): string | undefined {
		return this.#machine;
	}

	get auditAs(): string | undefined {
		return this.#auditAs;
	}

	/**
	 * The machine or server has another name. The service stays: what runs, the limits and the order of saves go on as they
	 * were.
	 */
	renameMachine(machine: string, auditAs: string): void {
		this.#machine = machine;
		this.#auditAs = auditAs;
	}

	/**
	 * Says which folders must not be touched now (NAS shares that do not answer): asked for every request, which then carries
	 * them to the helper.
	 */
	avoidFrom(avoided: () => string[]): void {
		this.#avoided = avoided;
	}

	/** Says which data disks there are and what of them is neod's: asked for every request, as above. */
	fenceDisks(disks: () => DiskFence[]): void {
		this.#disks = disks;
	}

	/** The folders of the shares that must not be touched now. */
	avoided(): string[] {
		return this.#avoided();
	}

	/** The home folder alone: one helper call, where `home()` also looks at every place. */
	async homePath(): Promise<string> {
		const { result } = await this.#quickCall({ op: "home" });
		return String(result.home);
	}

	/** Where the place with this id is, if there is one. */
	placePath(id: string): string | undefined {
		return this.#places.find((place) => place.id === id)?.path;
	}

	/** Where the places served by the neo user are. */
	get placePaths(): string[] {
		return this.#places.map((place) => place.path);
	}

	/** Where each path really leads, in the order asked; no link into a silent share is followed. */
	async resolve(paths: readonly string[]): Promise<Walked[]> {
		const batches: string[][] = [];
		let bytes = 0;
		for (const path of paths) {
			const size = Buffer.byteLength(JSON.stringify(path)) + 1;
			if (batches.length === 0 || bytes + size > RESOLVE_BATCH_BYTES) {
				batches.push([]);
				bytes = 0;
			}
			batches[batches.length - 1]?.push(path);
			bytes += size;
		}
		const found: Walked[] = [];
		// one after the other: they share the quick-call slots with the rest of the panel
		for (const batch of batches) {
			const { result } = await this.#quickCall(
				{ op: "resolve", paths: batch },
				undefined,
				RESOLVE_MS,
			);
			const entries = result.entries;
			if (
				!Array.isArray(entries) ||
				entries.length !== batch.length ||
				!entries.every(
					(e) =>
						isPlain(e) &&
						typeof e.real === "string" &&
						WALK_ENDS.has(e.type as WalkEnd),
				)
			)
				throw this.#nonsense();
			found.push(...(entries as Walked[]));
		}
		return found;
	}

	async home(): Promise<FilesHome> {
		const { result } = await this.#quickCall({ op: "home" });
		const home = String(result.home);
		const wanted: Array<
			Pick<FilePlace, "id" | "label" | "path"> & { as: FilePlace["as"] }
		> = [
			{ id: "home", label: "Home", path: home, as: "login" },
			{
				id: "host",
				label: this.machine === undefined ? "Host (/)" : `${this.machine} (/)`,
				path: "/",
				as: "login",
			},
			...this.#places.map((place) => ({ ...place, as: "neo" as const })),
		];
		// These are the places of a machine, a saved server and the Assistant; the panel's sidebar for this server's files is
		// built from them (files/places.ts).
		const complete = (
			place: (typeof wanted)[number],
			available: boolean,
		): FilePlace => ({
			...place,
			...(PLACE_GROUPS[place.id] ?? { group: "locations", kind: "yours" }),
			available,
			reason: available ? null : "Folder not found",
			detach: null,
		});
		// One after the other: they share the 8 quick-call slots with the rest of the panel, and a place that is
		// refused for want of a slot must not look like a place that is not there.
		const places: FilePlace[] = [];
		for (const place of wanted) {
			const gone = place.id === "home" && result.homeMissing === true;
			const available =
				!gone &&
				(this.#placesExist ||
					(await this.#quickCall({
						op: "stat",
						path: place.path,
					}).then(
						() => true,
						() => false,
					)));
			// Removable drives: a place for each one that is mounted (a folder of its own below /media/neo each).
			if (place.id === "drives") {
				const entries = available
					? await this.list(place.path).then(
							(listing) => listing.entries,
							() => [],
						)
					: [];
				const drives = entries.filter((entry) => entry.type === "dir");
				for (const [i, { name }] of drives.entries())
					places.push({
						...complete(
							{
								id: `drive:${i}`,
								label: name,
								path: `${place.path}/${name}`,
								as: "neo",
							},
							true,
						),
						detach: { kind: "drive", name, connected: true },
					});
				continue;
			}
			places.push(complete(place, available));
		}
		return {
			home,
			user: String(result.user),
			...(nonNegativeInt(result.uid) ? { uid: result.uid as number } : {}),
			...(nonNegativeInt(result.gid) ? { gid: result.gid as number } : {}),
			maxUploadBytes: this.maxUploadBytes,
			places,
			...(this.machine === undefined ? {} : { machine: this.machine }),
			capabilities: this.#capabilities,
		};
	}

	async list(path: string): Promise<FileListResult> {
		const { result } = await this.#quickCall({ op: "list", path });
		return result as unknown as FileListResult;
	}

	/** The entries below a folder (breadth first, links not entered), as paths relative to it. */
	async tree(
		path: string,
		maxDepth: number,
		maxEntries: number,
	): Promise<FileTreeResult> {
		const { result } = await this.#quickCall({
			op: "tree",
			path,
			maxDepth,
			maxEntries,
		});
		return result as unknown as FileTreeResult;
	}

	/** A search in the text files below a folder; the helper stops on its own after 10 s and says `truncated`. */
	async grep(input: {
		path: string;
		pattern: string;
		literal: boolean;
		glob: string | null;
		skip: string[];
		skipEnv?: boolean;
		maxMatches: number;
	}): Promise<FileGrepResult> {
		const { result } = await this.#quickCall({
			op: "grep",
			path: input.path,
			pattern: input.pattern,
			literal: input.literal,
			glob: input.glob,
			skip: input.skip,
			skipEnv: input.skipEnv === true,
			maxMatches: input.maxMatches,
			maxFileBytes: FILES.GREP_MAX_FILE_BYTES,
		});
		return result as unknown as FileGrepResult;
	}

	async stat(path: string): Promise<FileEntry> {
		const { result } = await this.#quickCall({ op: "stat", path });
		return result as unknown as FileEntry;
	}

	/** `stat` with the owner and group. */
	async info(path: string): Promise<FileInfo> {
		const { result } = await this.#quickCall({ op: "info", path });
		return result as unknown as FileInfo;
	}

	/** Free and total bytes of the file system `path` is on. A path that does not answer ends with the quick-call time limit. */
	async statfs(path: string): Promise<FileFsStats> {
		const { result } = await this.#quickCall({ op: "statfs", path });
		return result as unknown as FileFsStats;
	}

	/** The size of a folder; the helper stops at its limits and answers `complete: false`. */
	async count(path: string): Promise<FileCount> {
		const { result } = await this.#quickCall({
			op: "count",
			path,
			maxEntries: FILES.COUNT_MAX_ENTRIES,
			budgetMs: FILES.COUNT_BUDGET_MS,
		});
		return result as unknown as FileCount;
	}

	async read(
		path: string,
		options: { noFollow?: boolean } = {},
	): Promise<FileReadResult> {
		const { result, body } = await this.#quickCall({
			op: "read",
			path,
			...(options.noFollow ? { noFollow: true } : {}),
		});
		if (result.kind === "text") {
			let content: string;
			try {
				content = UTF8.decode(body);
			} catch {
				throw new FilesFailure(
					"IO",
					`${this.machine ?? "The host"} sent an answer that does not make sense`,
				);
			}
			return {
				kind: "text",
				content,
				token: String(result.token),
				size: Number(result.size),
				mtime: Number(result.mtime),
				mode: Number(result.mode),
			};
		}
		return {
			kind: result.kind as "binary" | "encoding" | "toolarge",
			size: Number(result.size),
		};
	}

	// Changes

	/** Saves one edit. Saves of one path run one after the other, so two of them cannot both pass the conflict check. */
	save(input: FileSaveInput): Promise<FileSaveResult> {
		const data = Buffer.from(input.content, "utf8");
		return this.#locks.run(input.path, async () => {
			const { result } = await this.#quickCall(
				{
					op: "write",
					path: input.path,
					token: input.token,
					force: input.force === true,
					size: data.length,
				},
				data,
				this.#writeTimeoutMs,
			);
			return result as unknown as FileSaveResult;
		});
	}

	async create(
		path: string,
		kind: "file" | "dir",
		options: { mode?: number } = {},
	): Promise<void> {
		await this.#quickCall({
			op: "create",
			path,
			kind,
			...(options.mode === undefined ? {} : { mode: options.mode }),
		});
	}

	rename(from: string, to: string): Promise<void> {
		return this.#locks.run(from, async () => {
			try {
				await this.#quickCall({ op: "rename", from, to });
			} catch (error) {
				if (
					!(error instanceof FilesFailure) ||
					error.filesCode !== "CROSS_DEVICE"
				)
					throw error;
				// Two shares are two mounts even on one NAS, and rename cannot cross between them: move by copy, then delete the original.
				// What the original is now, to see below whether it changed while it was copied (other clients may write to a share).
				const before = await this.stat(from);
				let copied: FileCopyResult;
				try {
					copied = await this.copy(from, to);
				} catch (copyError) {
					if (
						copyError instanceof FilesFailure &&
						copyError.filesCode === "CROSS_DEVICE"
					)
						throw error;
					throw copyError;
				}
				const { links, special, mounts, unreadable } = copied.skipped;
				const left = links + special + mounts + unreadable;
				if (left > 0) {
					throw new FilesFailure(
						"INCOMPLETE",
						`Copied to the new place, but ${left} items could not be copied (links, special files, mount points or unreadable files), so the original was kept`,
					);
				}
				let after: FileEntry;
				try {
					after = await this.stat(from);
				} catch (statError) {
					throw new FilesFailure(
						"INCOMPLETE",
						`Copied to the new place, but the original could not be checked afterwards, so it was kept: ${statError instanceof Error ? statError.message : String(statError)}`,
					);
				}
				// A file: its size or time changed. A folder: its own time changed (an entry was added, removed or renamed in it).
				// Inside a folder the helper's copy has already compared every file and folder of the tree with its plan after the last
				// byte was copied (names, kinds, sizes, times), and failed the whole copy on any difference. What remains uncovered is
				// the window between that check and the removal of the original, plus changes a share does not show yet (attribute
				// cache) or that keep size and time.
				const changed =
					after.type !== before.type ||
					after.mtime !== before.mtime ||
					(before.type !== "dir" && after.size !== before.size);
				if (changed) {
					throw new FilesFailure(
						"INCOMPLETE",
						"Copied to the new place, but the original changed during the copy, so it was kept",
					);
				}
				try {
					// Not remove(): it takes the same lock as this call. The copy's time limit: a big folder takes longer than a quick call.
					await this.#quickCall(
						{ op: "remove", path: from, recursive: true },
						undefined,
						this.#copyMaxMs,
					);
				} catch (removeError) {
					throw new FilesFailure(
						removeError instanceof FilesFailure ? removeError.filesCode : "IO",
						`Copied to the new place, but removing the original failed, so it may be partly removed: ${removeError instanceof Error ? removeError.message : String(removeError)}`,
					);
				}
			}
		});
	}

	remove(path: string, recursive: boolean): Promise<void> {
		return this.#locks.run(path, async () => {
			await this.#quickCall(
				{ op: "remove", path, recursive },
				undefined,
				this.#removeTimeoutMs,
			);
		});
	}

	/**
	 * Copies a file or folder to a name that does not exist (nothing is replaced). It takes a transfer slot, may run long
	 * (`copyMaxMs`), and keeps the helper's input open while it works: when this service ends the call (the time limit, or an
	 * error) the helper sees its input end and takes away what it had made. The call is not tied to the browser's request (a
	 * tRPC mutation has no abort here): a page that is closed, or a tunnel that cuts the request, does not stop it. The copy
	 * then ends on its own, and a second try for the same name is refused as "exists".
	 */
	async copy(from: string, to: string): Promise<FileCopyResult> {
		const release = this.#takeTransfer();
		let call: HelperCall | undefined;
		try {
			call = await this.#start({
				op: "copy",
				from,
				to,
				maxEntries: FILES.ARCHIVE_MAX_ENTRIES,
				maxBytes: FILES.ARCHIVE_MAX_BYTES,
			});
			const header = await this.#longAnswer(call, "copy");
			if (!header.ok) throw new FilesFailure(header.code, header.message);
			const { entries, bytes, skipped } = header.result;
			if (
				!nonNegativeInt(entries) ||
				!nonNegativeInt(bytes) ||
				!isPlain(skipped) ||
				!(["links", "special", "mounts", "unreadable"] as const).every((key) =>
					nonNegativeInt(skipped[key]),
				)
			) {
				throw this.#nonsense();
			}
			return {
				entries: entries as number,
				bytes: bytes as number,
				skipped: skipped as unknown as FileCopyResult["skipped"],
			};
		} catch (error) {
			call?.abort();
			throw error;
		} finally {
			release();
		}
	}

	/**
	 * Unpacks a `.zip` (docs/files-browser.md, "Zip extraction"). Like a copy it takes a transfer slot, may run long
	 * (`copyMaxMs`) and keeps the helper's input open while it works: when this service ends the call, the helper sees its
	 * input end and stops. With `onConflict: "ask"` the answer lists the names that exist and nothing is written.
	 */
	async extract(input: {
		path: string;
		target: "folder" | "here";
		onConflict: "ask" | "replace" | "skip";
		removeZip: boolean;
	}): Promise<FileExtractResult> {
		const release = this.#takeTransfer();
		let call: HelperCall | undefined;
		try {
			call = await this.#start({
				op: "extract",
				path: input.path,
				target: input.target,
				onConflict: input.onConflict,
				removeZip: input.removeZip,
				maxEntries: FILES.EXTRACT_MAX_ENTRIES,
				maxBytes: FILES.EXTRACT_MAX_BYTES,
				maxDepth: FILES.EXTRACT_MAX_DEPTH,
			});
			const header = await this.#longAnswer(call, "extract");
			if (!header.ok) throw new FilesFailure(header.code, header.message);
			return this.#extractResult(header.result);
		} catch (error) {
			call?.abort();
			throw error;
		} finally {
			release();
		}
	}

	/** The checked answer of an extract: a machine's helper is not trusted, so the shape and the bounds are verified here. */
	#extractResult(result: Record<string, unknown>): FileExtractResult {
		const names = (value: unknown, max: number): value is string[] =>
			Array.isArray(value) &&
			value.length <= max &&
			value.every((name) => boundedString(name, MAX_PATH));
		if (result.status === "conflicts") {
			if (
				!names(result.conflicts, FILES.EXTRACT_LIST_MAX) ||
				!nonNegativeInt(result.total)
			) {
				throw this.#nonsense();
			}
			return {
				status: "conflicts",
				conflicts: result.conflicts,
				total: result.total as number,
			};
		}
		if (result.status === "done") {
			const { skipped } = result;
			if (
				!boundedString(result.dir, MAX_PATH) ||
				!result.dir.startsWith("/") ||
				!(["files", "dirs", "replaced", "kept", "skippedTotal"] as const).every(
					(key) => nonNegativeInt(result[key]),
				) ||
				!Array.isArray(skipped) ||
				skipped.length > FILES.EXTRACT_LIST_MAX ||
				!skipped.every(
					(item) =>
						isPlain(item) &&
						boundedString(item.name, MAX_PATH) &&
						typeof item.reason === "string" &&
						SKIP_REASONS.has(item.reason),
				)
			) {
				throw this.#nonsense();
			}
			return {
				status: "done",
				dir: result.dir,
				files: result.files as number,
				dirs: result.dirs as number,
				replaced: result.replaced as number,
				kept: result.kept as number,
				skipped: skipped as { name: string; reason: FileExtractSkipReason }[],
				skippedTotal: result.skippedTotal as number,
			};
		}
		throw this.#nonsense();
	}

	/**
	 * The answer of a call that may take long (a copy, an extract): waits for the header at most `copyMaxMs` (then the call
	 * is aborted), checks it, and lets go of the helper, which has said its last word.
	 */
	async #longAnswer(
		started: HelperCall,
		what: "copy" | "extract",
	): Promise<HelperHeader> {
		// The helper hangs up as soon as it has answered, and a closed connection makes the writing side fail: that is
		// not an error of ours (it was an uncaught 'error' event, found on a real host, that would have ended neo).
		started.stdin.on("error", () => {});
		let late = false;
		const timer = setTimeout(() => {
			late = true;
			started.abort();
		}, this.#copyMaxMs);
		timer.unref();
		let header: HelperHeader;
		try {
			header = await started.header;
		} catch (error) {
			throw late
				? new NeoError(
						"UNAVAILABLE",
						`The ${what} took longer than ${Math.round(this.#copyMaxMs / 60_000)} minutes and was stopped`,
					)
				: this.#unavailable(error);
		} finally {
			clearTimeout(timer);
		}
		header = this.#accept(header);
		// The helper has said its last word: let go of it (a machine's is not trusted to leave on its own).
		if (!started.stdin.destroyed) started.stdin.end();
		this.#stopAfterGrace(started);
		return header;
	}

	// Transfers

	/**
	 * Streams `stream` (exactly `size` bytes) into `<dir>/<name>`: a temporary file in that folder, renamed when it is
	 * whole. Resolves when the file is in place; on any failure nothing is left behind.
	 */
	async upload(input: {
		dir: string;
		name: string;
		size: number;
		overwrite: boolean;
		stream: Readable;
		signal?: AbortSignal;
	}): Promise<{ size: number; name: string }> {
		if (input.size > this.maxUploadBytes) {
			throw new FilesFailure(
				"TOO_LARGE",
				"That file is larger than the upload limit",
			);
		}
		const release = this.#takeTransfer();
		let call: HelperCall | undefined;
		try {
			call = await this.#start({
				op: "upload",
				dir: input.dir,
				name: input.name,
				size: input.size,
				overwrite: input.overwrite,
				maxBytes: this.maxUploadBytes,
			});
			const started = call;
			const stop = () => started.abort();
			input.signal?.addEventListener("abort", stop, { once: true });
			// called off while the helper was being started: that abort is not heard again
			if (input.signal?.aborted) stop();
			// The helper may answer before it has read everything (the name is taken): then its input closes under the pipe.
			const piped = pipelineAsync(input.stream, started.stdin).catch(() => {});
			// Once the whole body is in the helper's hands it must answer soon (a machine's helper may not): then it is stopped and the slot freed.
			let answerTimer: ReturnType<typeof setTimeout> | undefined;
			let unanswered = false;
			let answered = false;
			void piped.then(() => {
				if (answered) return;
				answerTimer = setTimeout(() => {
					unanswered = true;
					started.abort();
				}, this.#uploadAnswerMs);
				answerTimer.unref();
			});
			let header: HelperHeader;
			try {
				header = await started.header;
			} catch (error) {
				throw this.#noAnswer(error, unanswered);
			} finally {
				answered = true;
				clearTimeout(answerTimer);
				input.signal?.removeEventListener("abort", stop);
			}
			header = this.#accept(header);
			// A helper has said its last word with the answer. One that goes on (a machine's is not trusted) is stopped.
			let extra = 0;
			started.body.on("data", (chunk: Buffer) => {
				extra += chunk.length;
				if (extra > QUICK_BODY_BYTES) started.abort();
			});
			// The header reader left the stream paused, and a listener does not resume a paused stream: without this the
			// flood is never read and only the `afterAnswerMs` timer ends a helper that goes on.
			started.body.resume();
			let late: ReturnType<typeof setTimeout> | undefined;
			const gone = new Promise<void>((resolve) => {
				late = setTimeout(() => {
					extra = Number.POSITIVE_INFINITY;
					started.abort();
					resolve();
				}, this.#afterAnswerMs);
			});
			await Promise.race([Promise.all([piped, started.exited]), gone]).finally(
				() => clearTimeout(late),
			);
			if (extra > QUICK_BODY_BYTES) {
				throw new NeoError(
					"UNAVAILABLE",
					`${this.machine ?? "The host"} did not end the upload properly`,
				);
			}
			if (!header.ok) throw new FilesFailure(header.code, header.message);
			if (
				!nonNegativeInt(header.result.size) ||
				!boundedString(header.result.name, MAX_NAME)
			) {
				throw this.#nonsense();
			}
			return {
				size: Number(header.result.size),
				name: String(header.result.name),
			};
		} catch (error) {
			if (call) {
				const stuck = call;
				// Give the helper a moment to clean up after the end of its input, then stop it.
				const timer = setTimeout(() => stuck.abort(), 5000);
				timer.unref();
				void stuck.exited.finally(() => clearTimeout(timer));
				stuck.stdin.destroy();
			}
			throw error;
		} finally {
			release();
		}
	}

	/** Opens a file for download. The caller streams `body` and calls `done()` when the response is over. */
	download(path: string): Promise<Download> {
		return this.#stream({ op: "download", path }, undefined, () => ({}));
	}

	/**
	 * Opens a file, or one range of it, to be shown in the browser. Like `download`, but it takes no transfer slot: the
	 * preview route has a pool of its own, so that a video that is playing does not stop an upload.
	 */
	preview(path: string, range: ByteRange | null): Promise<PreviewDownload> {
		return this.#stream(
			{ op: "download", path, ...(range === null ? {} : { range }) },
			// A start counts against the preview pool until it is answered, so it may not wait for ever.
			this.#timeoutMs,
			(result) => {
				const { size, total, start, unsatisfiable } = result;
				if (
					!nonNegativeInt(total) ||
					!nonNegativeInt(start) ||
					typeof unsatisfiable !== "boolean" ||
					(size as number) > (total as number) ||
					(start as number) + (size as number) > (total as number) ||
					(unsatisfiable && size !== 0)
				) {
					throw this.#nonsense();
				}
				return {
					total: total as number,
					start: start as number,
					unsatisfiable,
				};
			},
			{ slot: false },
		);
	}

	/**
	 * Looks at what a zip of `names` in `dir` would hold, without making it: the same answer the real one starts with (its
	 * exact length, the number of items, what was left out), or the refusal the real one would give.
	 */
	async archivePlan(input: ArchiveInput): Promise<ArchiveSummary> {
		const { result } = await this.#quickCall(
			this.#archiveRequest(input, true),
			undefined,
			this.#archivePlanMs,
		);
		return this.#summary(result);
	}

	/**
	 * Opens a zip of `names` in `dir` for download. The length is known before the first byte (store-only, no compression), so
	 * the response has a `Content-Length` and a cut-off is a failed download. Like a download it holds one of the transfer slots.
	 */
	async archive(input: ArchiveInput): Promise<ArchiveDownload> {
		return this.#stream(
			this.#archiveRequest(input, false),
			this.#archivePlanMs,
			(result) => this.#summary(result),
		);
	}

	#archiveRequest(input: ArchiveInput, dryRun: boolean): HelperRequest {
		return {
			op: "archive",
			dir: input.dir,
			names: input.names,
			dryRun,
			maxEntries: FILES.ARCHIVE_MAX_ENTRIES,
			maxBytes: FILES.ARCHIVE_MAX_BYTES,
		};
	}

	/** The summary of an archive answer, checked: it comes from a helper that may be a machine's. */
	#summary(result: Record<string, unknown>): ArchiveSummary {
		const skipped = result.skipped;
		if (
			!nonNegativeInt(result.size) ||
			(result.size as number) > 2 * FILES.ARCHIVE_MAX_BYTES ||
			!nonNegativeInt(result.entries) ||
			(result.entries as number) > FILES.ARCHIVE_MAX_ENTRIES ||
			!nonNegativeInt(result.bytes) ||
			(result.bytes as number) > FILES.ARCHIVE_MAX_BYTES ||
			!boundedString(result.name, MAX_NAME) ||
			!isPlain(skipped) ||
			!(["links", "special", "mounts", "unreadable"] as const).every((key) =>
				nonNegativeInt(skipped[key]),
			)
		) {
			throw this.#nonsense();
		}
		return {
			name: result.name as string,
			entries: result.entries as number,
			bytes: result.bytes as number,
			size: result.size as number,
			skipped: skipped as unknown as ArchiveSummary["skipped"],
		};
	}

	/**
	 * A call whose answer is a header and then a body of exactly `size` bytes (a file, a zip). `headerMs` bounds the wait for
	 * the header (a zip is planned first, which walks the tree). `extra` checks what else the header says. It holds one of
	 * the transfer slots until the helper is gone, unless `slot` is false.
	 */
	async #stream<E extends object>(
		request: HelperRequest,
		headerMs: number | undefined,
		extra: (result: Record<string, unknown>) => E,
		{ slot = true }: { slot?: boolean } = {},
	): Promise<Download & E> {
		const release = slot ? this.#takeTransfer() : () => {};
		let call: HelperCall | undefined;
		try {
			call = await this.#start(request);
			const started = call;
			let header: HelperHeader;
			let late = false;
			const timer =
				headerMs === undefined
					? undefined
					: setTimeout(() => {
							late = true;
							started.abort();
						}, headerMs);
			try {
				header = await started.header;
			} catch (error) {
				throw late
					? new NeoError(
							"UNAVAILABLE",
							`${this.machine ?? "The host"} did not answer in time`,
						)
					: this.#unavailable(error);
			} finally {
				clearTimeout(timer);
			}
			header = this.#accept(header);
			if (!header.ok) {
				started.abort();
				throw new FilesFailure(header.code, header.message);
			}
			const size = Number(header.result.size);
			if (
				!Number.isSafeInteger(size) ||
				size < 0 ||
				!Number.isFinite(Number(header.result.mtime)) ||
				!boundedString(header.result.name, MAX_NAME)
			) {
				started.abort();
				throw new FilesFailure(
					"IO",
					`${this.machine ?? "The host"} sent an answer that does not make sense`,
				);
			}
			let more: E;
			try {
				more = extra(header.result);
			} catch (error) {
				started.abort();
				throw error;
			}
			let sent = 0;
			const counter = new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					sent += chunk.length;
					// More than the header promised: stop at once, not after the whole stream.
					if (sent > size) {
						return callback(
							new FilesFailure(
								"INCOMPLETE",
								"The file changed while it was sent",
							),
						);
					}
					callback(null, chunk);
				},
				flush(callback) {
					callback(
						sent === size
							? null
							: new FilesFailure(
									"INCOMPLETE",
									"The file changed while it was sent",
								),
					);
				},
			});
			const body = counter;
			pipeline(started.body, counter, () => {});
			// A stream that is destroyed (the browser left) stops the helper.
			counter.once("close", () => started.abort());
			let released = false;
			const done = () => {
				if (!released) {
					released = true;
					release();
				}
			};
			void started.exited.finally(done);
			return {
				...more,
				size,
				mtime: Number(header.result.mtime),
				name: String(header.result.name),
				body,
				abort: () => started.abort(),
				done,
			};
		} catch (error) {
			call?.abort();
			release();
			throw error;
		}
	}

	// Internals

	#takeTransfer(): () => void {
		if (this.#transfers >= this.#maxTransfers) {
			throw new NeoError("UNAVAILABLE", FILES_TRANSFERS_BUSY);
		}
		this.#transfers += 1;
		let released = false;
		return () => {
			if (!released) {
				released = true;
				this.#transfers -= 1;
			}
		};
	}

	/** A call that ended without an answer: too late, or gone; with what it says about a change that may still happen. */
	#noAnswer(error: unknown, late: boolean): NeoError {
		if (!late && !(error instanceof HelperUnsettled))
			return this.#unavailable(error);
		const who = this.machine ?? "The host";
		const said = late
			? `${who} did not answer in time`
			: `The call to ${who} was stopped`;
		return new NeoError(
			"UNAVAILABLE",
			error instanceof HelperUnsettled ? `${said}. ${error.message}` : said,
		);
	}

	#unavailable(error: unknown): NeoError {
		return new NeoError(
			"UNAVAILABLE",
			error instanceof HelperUnavailable && error.message !== ""
				? // neod's own sentence where it has one: the message may name a path of this server
					(error.own ?? error.message)
				: this.machine === undefined
					? `Could not reach the host as ${this.user}`
					: `Could not reach ${this.machine}`,
			error instanceof HelperUnavailable && error.own !== undefined,
		);
	}

	async #start(request: HelperRequest): Promise<HelperCall> {
		// A task that runs inside `confinedTo` (the Assistant's tools on a directory stack) keeps the helper inside that folder.
		const disks =
			this.machine === undefined && request.op !== "home" ? this.#disks() : [];
		const folder =
			this.machine === undefined
				? (currentConfinement() ?? diskOf(request, disks))
				: undefined;
		const avoid =
			this.machine === undefined && request.op !== "home"
				? this.#avoided()
				: [];
		try {
			return await this.#executor.start({
				...request,
				...(folder === undefined ? {} : { confineTo: folder }),
				...(avoid.length === 0 ? {} : { avoid }),
				...(disks.length === 0 ? {} : { disks }),
			});
		} catch (error) {
			throw this.#unavailable(error);
		}
	}

	#nonsense(): FilesFailure {
		return new FilesFailure(
			"IO",
			`${this.machine ?? "The host"} sent an answer that does not make sense`,
		);
	}

	/**
	 * The header a helper sent, checked before anything is done with it: an answer is a result object, a refusal has a code
	 * this server knows and a bounded one-line message. Anything else is not an answer.
	 */
	#accept(header: unknown): HelperHeader {
		if (!isPlain(header) || typeof header.ok !== "boolean") {
			throw this.#nonsense();
		}
		if (header.ok) {
			if (!isPlain(header.result)) throw this.#nonsense();
			return header as unknown as HelperHeader;
		}
		if (
			typeof header.code !== "string" ||
			!Object.hasOwn(NEO_CODE, header.code) ||
			typeof header.message !== "string"
		) {
			throw this.#nonsense();
		}
		return {
			ok: false,
			code: header.code as FilesErrorCode,
			message: tidyMessage(header.message),
		} as HelperHeader;
	}

	/**
	 * The answer of a small call is data from the helper, and a machine's is not trusted: its shape is checked here, cheaply
	 * and with a bound on the number of entries, before anything (the router's output check) spends memory on it.
	 */
	#checkAnswer(request: HelperRequest, result: unknown): void {
		const where = this.machine ?? "The host";
		const nonsense = () =>
			new FilesFailure(
				"IO",
				`${where} sent an answer that does not make sense`,
			);
		if (!isPlain(result)) throw nonsense();
		if (request.op === "list") {
			const entries = result.entries;
			if (!Array.isArray(entries)) throw nonsense();
			if (entries.length > FILES.LIST_MAX_ENTRIES) {
				throw new NeoError(
					"UNAVAILABLE",
					`${where} sent more data than it should have; the call was stopped`,
				);
			}
			if (
				!boundedString(result.path, MAX_PATH) ||
				typeof result.truncated !== "boolean" ||
				(result.skipped !== undefined && !nonNegativeInt(result.skipped)) ||
				!entries.every(wellFormedEntry)
			) {
				throw nonsense();
			}
		} else if (request.op === "home") {
			if (
				!boundedString(result.home, MAX_PATH) ||
				!boundedString(result.user, MAX_NAME)
			) {
				throw nonsense();
			}
		} else if (request.op === "read") {
			const sized = nonNegativeInt(result.size);
			if (
				!sized ||
				(result.kind === "text"
					? (result.size as number) > FILES.MAX_EDIT_BYTES ||
						!boundedString(result.token, 100) ||
						!nonNegativeInt(result.mtime) ||
						!nonNegativeInt(result.mode)
					: !READ_KINDS.has(result.kind as string))
			) {
				throw nonsense();
			}
		} else if (request.op === "tree") {
			const entries = result.entries;
			if (!Array.isArray(entries)) throw nonsense();
			if (
				entries.length > FILES.TREE_MAX_ENTRIES ||
				typeof result.truncated !== "boolean" ||
				!entries.every(
					(entry) =>
						isPlain(entry) &&
						boundedString(entry.path, MAX_PATH) &&
						ENTRY_TYPES.has(entry.type as string) &&
						nonNegativeInt(entry.size),
				)
			) {
				throw nonsense();
			}
		} else if (request.op === "grep") {
			const matches = result.matches;
			if (!Array.isArray(matches)) throw nonsense();
			const line = (value: unknown) =>
				value === null || boundedString(value, FILES.GREP_LINE_CHARS);
			if (
				matches.length > FILES.GREP_MAX_MATCHES ||
				typeof result.truncated !== "boolean" ||
				!nonNegativeInt(result.skippedLarge) ||
				!nonNegativeInt(result.skippedBinary) ||
				!matches.every(
					(match) =>
						isPlain(match) &&
						boundedString(match.path, MAX_PATH) &&
						nonNegativeInt(match.line) &&
						boundedString(match.text, FILES.GREP_LINE_CHARS) &&
						line(match.before) &&
						line(match.after),
				)
			) {
				throw nonsense();
			}
		} else if (request.op === "stat" && !wellFormedEntry(result)) {
			throw nonsense();
		} else if (request.op === "info") {
			const name = (value: unknown) =>
				value === null || boundedString(value, MAX_NAME);
			if (
				!wellFormedEntry(result) ||
				!nonNegativeInt(result.uid) ||
				!nonNegativeInt(result.gid) ||
				!name(result.owner) ||
				!name(result.group)
			) {
				throw nonsense();
			}
		} else if (request.op === "statfs") {
			if (
				!nonNegativeInt(result.freeBytes) ||
				!nonNegativeInt(result.totalBytes) ||
				typeof result.dev !== "string" ||
				!/^\d{1,20}$/.test(result.dev)
			) {
				throw nonsense();
			}
		} else if (request.op === "count") {
			if (
				typeof result.complete !== "boolean" ||
				!(["bytes", "files", "folders", "unreadable"] as const).every((key) =>
					nonNegativeInt(result[key]),
				)
			) {
				throw nonsense();
			}
		} else if (request.op === "write" && typeof result.status !== "string") {
			throw nonsense();
		} else if (request.op === "archive") {
			// A dry run's answer: the same fields as the real one (it has no body).
			this.#summary(result);
		}
	}

	/**
	 * A call that is over (answered, refused, failed, timed out) is stopped if its helper is still there after a moment: a
	 * machine's helper may keep its ssh connection open, and nothing else would ever close it.
	 */
	#stopAfterGrace(call: HelperCall): void {
		const timer = setTimeout(() => call.abort(), this.#graceMs);
		timer.unref();
		void call.exited.finally(() => clearTimeout(timer));
	}

	/**
	 * A read is only believed when it arrived whole: the body is as long as the header said and the helper ended cleanly
	 * (a connection that dropped mid-body leaves a short body and an exit that is not 0). A short text with the file's real
	 * token would otherwise be saved over the file.
	 */
	async #wholeAnswer(
		call: HelperCall,
		result: Record<string, unknown>,
		received: number,
	): Promise<void> {
		const cut = () =>
			new NeoError(
				"UNAVAILABLE",
				`The connection to ${this.machine ?? "the host"} was cut short; the file was not opened`,
			);
		const expected = result.kind === "text" ? (result.size as number) : 0;
		if (received !== expected) throw cut();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const code = await Promise.race([
			call.exited,
			new Promise<"lingering">((resolve) => {
				timer = setTimeout(() => resolve("lingering"), this.#graceMs);
			}),
		]);
		clearTimeout(timer);
		// null: ended without a code (a socket that closed); the length check above is what counts there.
		if (code === "lingering" || (code !== null && code !== 0)) throw cut();
	}

	/** A call with a small answer: runs to the end, with a time limit. */
	async #quickCall(
		request: HelperRequest,
		input?: Uint8Array,
		timeoutMs = this.#timeoutMs,
	): Promise<{ result: Record<string, unknown>; body: Buffer }> {
		if (this.#quick >= this.#maxQuick) {
			throw new NeoError(
				"UNAVAILABLE",
				filesBusyText(this.machine ?? "The host"),
			);
		}
		this.#quick += 1;
		try {
			const call = await this.#start(request);
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				call.abort();
			}, timeoutMs);
			try {
				if (input) call.stdin.end(input);
				else call.stdin.end();
				let header: HelperHeader;
				try {
					header = await call.header;
				} catch (error) {
					throw this.#noAnswer(error, timedOut);
				}
				header = this.#accept(header);
				if (!header.ok) throw new FilesFailure(header.code, header.message);
				// Only a text file that is read has a body, and exactly as long as its header says: a helper that streams more
				// (a machine's is not trusted) is stopped.
				const cap =
					request.op === "read" &&
					header.result.kind === "text" &&
					nonNegativeInt(header.result.size)
						? Math.min(header.result.size as number, FILES.MAX_EDIT_BYTES)
						: 0;
				const chunks: Buffer[] = [];
				let total = 0;
				// This server's own helper may stay behind after its answer, caught in a share that stopped answering: what is
				// said in the header of a listing or of `resolve` is not held up for its end.
				const headerOnly =
					request.op === "resolve" ||
					(request.op === "list" && this.machine === undefined);
				for await (const chunk of headerOnly ? [] : call.body) {
					total += (chunk as Buffer).length;
					if (total > cap) {
						call.abort();
						throw new NeoError(
							"UNAVAILABLE",
							`${this.machine ?? "The host"} sent more data than it should have; the call was stopped`,
						);
					}
					chunks.push(chunk as Buffer);
				}
				this.#checkAnswer(request, header.result);
				if (timedOut) {
					throw new NeoError(
						"UNAVAILABLE",
						`${this.machine ?? "The host"} did not answer in time`,
					);
				}
				if (request.op === "read") {
					await this.#wholeAnswer(call, header.result, total);
				}
				return { result: header.result, body: Buffer.concat(chunks) };
			} finally {
				clearTimeout(timer);
				call.stdin.destroy();
				this.#stopAfterGrace(call);
			}
		} finally {
			this.#quick -= 1;
		}
	}
}

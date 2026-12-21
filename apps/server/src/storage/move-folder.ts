import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	chown,
	lstat,
	mkdir,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	type NasMount,
	NasPanel,
	NeoError,
	NfsServer,
	OLD_PREFIX,
	PANEL_BYTES,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// Moving a managed folder (docs/storage-order.md): iCloud, the Google Photos import and the one-time move tool share this. It decides
// whether a move may happen (`planMove`), runs it in a container as the owner of the target (`runMove`), checks that a folder the owner
// moved in the NAS's own panel is complete at the new place (`fingerprint`, `samePlace`), and says when the panel is worth suggesting.
//
// What it promises: copy, check, only then does the caller switch any stored path; the old folder is renamed beside itself and kept
// (nothing is deleted here); a stopped move goes on where it was; only the folder's own files are touched, nothing is followed
// through a link; two folders that overlap are refused.

// ---- the ends and the plan ----

export interface FolderEnd {
	kind: "home" | "share" | "local";
	/** Where the file service (home) or this host (share, local) calls the folder. */
	path: string;
	/** Who owns the files that are written there: the login user's folders, or neo's. */
	owner: "login" | "neo";
	/** Where Docker mounts it from, when that is not `path` (the mock host's home folder lies in a folder of its own). */
	host?: string;
	/** The NAS share of a `share` end. */
	share?: string | null;
}

/** A part of the source that goes to a place in the target: `src` and `dst` are relative to the two folders ("" is the folder). */
export interface Piece {
	src: string;
	dst: string;
	/** Names below `src` that stay behind. */
	exclude?: string[];
	/** Not there: not an error. */
	optional?: boolean;
}

/** A file of the target that is made from a file of the source (the lists of a legacy archive, cut in two). */
export interface Transform {
	kind: "marker" | "split-keys" | "split-paths";
	from: string;
	to: string;
	keep?: "drive" | "photos";
}

export interface MovePlan {
	from: FolderEnd;
	to: FolderEnd;
	sameFs: boolean;
	files: number;
	bytes: number;
	freeBytes: number;
	pieces: Piece[];
	transforms: Transform[];
	/** A stopped move of these two folders is there; the target is not empty because of it. */
	resume: boolean;
}

export type MoveRefusal =
	| "bad_path"
	| "overlap"
	| "source_missing"
	| "source_links"
	| "target_not_empty"
	| "no_room"
	| "unavailable";

export class MoveRefused extends NeoError {
	constructor(
		readonly reason: MoveRefusal,
		message: string,
	) {
		super("INVALID", message);
		this.name = "MoveRefused";
	}
}

export interface EndInfo {
	files: number;
	bytes: number;
	/** Links, devices and the like: never followed, never copied, and a reason not to move. */
	special: number;
	/** The file system's id: two folders on one are on one when the ids are the same. */
	dev: string;
	empty: boolean;
}

export interface MoveDeps {
	/** The folder `sub` below `end` as it is now (nothing followed); null when it is not there. */
	info(end: FolderEnd, sub: string): Promise<EndInfo | null>;
	/** Free bytes and file system of the folder, or of the nearest folder above it that is there (it is made when the move starts). */
	space(end: FolderEnd): Promise<{ freeBytes: number; dev: string }>;
	/** A stopped move of these two folders left its journal. */
	resumable(from: FolderEnd, to: FolderEnd): Promise<boolean>;
}

const WHOLE: Piece[] = [{ src: "", dst: "" }];

/** The same or one in the other. Without regard to case: a share can be case-insensitive, and refusing too much is the safe side. */
export const foldersOverlap = (a: string, b: string): boolean => {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

/** An absolute path of plain segments: no `..`, no `.`, no empty segment, no NUL, not the root. */
export const plainFolder = (path: string): boolean =>
	path.startsWith("/") &&
	path.length > 1 &&
	!path.includes("\0") &&
	path
		.slice(1)
		.split("/")
		.every((part) => part !== "" && part !== "." && part !== "..");

/** The folder both paths lie in (as deep as possible). */
export function commonAncestor(a: string, b: string): string {
	const x = a.split("/");
	const y = b.split("/");
	const common: string[] = [];
	for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
		if (x[i] !== y[i]) break;
		common.push(x[i] as string);
	}
	return common.join("/") || "/";
}

export const moveKey = (from: FolderEnd, to: FolderEnd): string =>
	createHash("sha256")
		.update(`${from.path}\0${to.path}`)
		.digest("hex")
		.slice(0, 20);

/** Whether a move of whole folders can be one rename: one file system and a place deep enough to mount (never `/` or `/srv`). */
const renameRoot = (from: FolderEnd, to: FolderEnd): string | null => {
	const root = commonAncestor(from.path, to.path);
	return root.split("/").length >= 3 ? root : null;
};

/**
 * Whether two ends are in one mount, the only place where a rename can work. The same device id is not enough: two shares of one NAS
 * volume can show one id (the NFS client shares the superblock) and are still two mount points, and `rename(2)` across them is EXDEV.
 * So: both in the home folder, both on one share, or both local (one file system by id; a bind mount that still splits them is
 * caught when the rename fails, see `crossDevice`).
 */
const oneMount = (a: FolderEnd, b: FolderEnd): boolean =>
	a.kind === b.kind &&
	(a.kind !== "share" || (a.share != null && a.share === b.share));

/** The worker's rename ended with EXDEV: the two folders are not in one mount after all, so the move is a copy. */
export const crossDevice = (error: unknown): boolean =>
	error instanceof MoveFailed && error.code === "cross_device";

export interface PlanOptions {
	from: FolderEnd;
	to: FolderEnd;
	deps: MoveDeps;
	/** Never plan the one-rename route (a rename of these two failed with EXDEV): copy. */
	noRename?: boolean;
	/** What goes where; the whole folder when absent. */
	pieces?: Piece[];
	transforms?: Transform[];
}

/**
 * Looks at both ends and says what a move would do, or why it may not happen: overlapping folders, a source that is not there or holds
 * links, a target that holds something (unless a stopped move of these two left it), too little room (the bytes and 5 %).
 */
export async function planMove(o: PlanOptions): Promise<MovePlan> {
	const { from, to, deps } = o;
	const pieces = o.pieces ?? WHOLE;
	for (const end of [from, to])
		if (!plainFolder(end.path))
			throw new MoveRefused("bad_path", "That is not a folder neod can move.");
	if (foldersOverlap(from.path, to.path))
		throw new MoveRefused(
			"overlap",
			"The new folder cannot be the old one, in it, or around it.",
		);
	let files = 0;
	let bytes = 0;
	let special = 0;
	let whole: EndInfo | null = null;
	for (const piece of pieces) {
		const info = await deps.info(from, piece.src);
		if (info === null) {
			if (piece.optional) continue;
			throw new MoveRefused(
				"source_missing",
				"The folder to move is not there.",
			);
		}
		if (piece.src === "") whole = info;
		files += info.files;
		bytes += info.bytes;
		special += info.special;
	}
	if (special > 0)
		throw new MoveRefused(
			"source_links",
			`The folder holds ${special} ${special === 1 ? "link or special entry" : "links or special entries"}. neod never follows a link, so it does not move such a folder.`,
		);
	const resume = await deps.resumable(from, to);
	const target = await deps.info(to, "");
	if (target !== null && !target.empty && !resume)
		throw new MoveRefused("target_not_empty", "The new folder is not empty.");
	const there = await deps.space(to).catch(() => {
		throw new MoveRefused(
			"unavailable",
			"The new folder cannot be reached (is the share mounted?).",
		);
	});
	const here = whole ? await deps.space(from).catch(() => null) : null;
	const root = renameRoot(from, to);
	const sameFs =
		o.noRename !== true &&
		pieces === WHOLE &&
		whole !== null &&
		oneMount(from, to) &&
		here !== null &&
		here.dev === there.dev &&
		root !== null &&
		// a rename keeps whoever owns the files: between a folder of the login user and one of neo's it would leave the files in the
		// wrong hands, so such a move is a copy, written as the owner of the new folder
		from.owner === to.owner &&
		(target === null || target.empty) &&
		!resume;
	if (!sameFs && there.freeBytes < Math.ceil(bytes * 1.05))
		throw new MoveRefused(
			"no_room",
			"There is not enough room in the new folder's disk.",
		);
	return {
		from,
		to,
		sameFs,
		files,
		bytes,
		freeBytes: there.freeBytes,
		pieces,
		transforms: o.transforms ?? [],
		resume,
	};
}

// ---- running a move ----

const MoveLine = z.discriminatedUnion("event", [
	z.object({ event: z.literal("stage"), name: z.string() }),
	z.object({
		event: z.literal("survey"),
		files: z.number(),
		bytes: z.number(),
	}),
	z.object({
		event: z.literal("progress"),
		files: z.number(),
		bytes: z.number(),
		total: z.number(),
		totalBytes: z.number(),
	}),
	z.object({ event: z.literal("aside"), name: z.string() }),
	z.object({
		event: z.literal("done"),
		files: z.number().optional(),
		bytes: z.number().optional(),
	}),
	z.object({
		event: z.literal("error"),
		code: z.string(),
		detail: z.string().optional(),
	}),
]);
type MoveLine = z.infer<typeof MoveLine>;

export const MOVE_ERROR_TEXT: Record<string, string> = {
	source_missing: "The folder to move is not there.",
	source_links:
		"The folder holds a link or a special entry. neod never follows a link, so it does not move such a folder.",
	source_changed:
		"A file changed while the folder was moved. Nothing was switched; start the move again when nothing writes there.",
	target_not_empty: "The new folder is not empty.",
	verify_failed:
		"The new folder is not the same as the old one. Nothing was switched and the old folder is untouched.",
	storage_unavailable:
		"The new folder cannot be reached (is the share mounted?).",
	storage_full: "There is not enough room in the new folder's disk.",
	cross_device: "The two folders are not on one file system.",
	filesystem:
		"The folder could not be written. A share must let the owner of the new folder write.",
	source_unreadable:
		"The folder to move cannot be read by the owner of the new folder (a folder of yours and a folder of neod's are read by different users). Nothing was switched and the old folder is untouched. Move the folder by hand, or give the new folder's owner read access first.",
	name_taken:
		"The old folder's name is taken by something that is not empty. Nothing was changed.",
	stopped: "The move was stopped. Start it again to go on where it was.",
};

export class MoveFailed extends Error {
	constructor(
		readonly code: string,
		message = MOVE_ERROR_TEXT[code] ?? "The move failed.",
	) {
		super(message);
		this.name = "MoveFailed";
	}
}

export interface MoveProgress {
	phase: "survey" | "copy";
	files: number;
	bytes: number;
	total: number;
	totalBytes: number;
}

export interface MoveRun {
	docker: Pick<DockerDriver, "runOnce">;
	/** The worker's image (by ID). */
	image: string;
	/** The folder for the journals of moves: `<root>/<moveKey>` holds one move's `input.json` and `journal.jsonl`. */
	journalRoot: string;
	/** Who the container is: the login user (with the extra group that shares the journal folder), or null for neo. */
	who: { user: string; groupAdd: number[] } | null;
	neoUser: string;
	/** What the worker's container is labelled with (it is swept when its job is gone). */
	labels: Record<string, string>;
	name: string;
	signal: AbortSignal;
	onProgress?: (p: MoveProgress) => void;
	log?: (line: string) => void;
	/** `YYYYMMDD` of today, in the host's zone. */
	today: () => string;
}

const hostOf = (end: FolderEnd) => end.host ?? end.path;

async function worker(
	o: MoveRun,
	dir: string,
	input: Record<string, unknown>,
	mounts: { source: string; target: string; readOnly: boolean }[],
	step: string,
): Promise<{ aside: string | null }> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const gid = o.who?.groupAdd[0];
	const shared = async (path: string, mode: number) => {
		if (gid === undefined) return;
		await chown(path, -1, gid);
		await chmod(path, mode);
	};
	// the container is not neo when a folder is the login user's: the group `neo-stacks` shares this folder and nothing else
	await shared(dir, 0o2770);
	const file = join(dir, "input.json");
	await writeFile(file, JSON.stringify(input), { mode: 0o600 });
	await shared(file, 0o660);
	const got: {
		failure: MoveFailed | null;
		done: boolean;
		aside: string | null;
	} = {
		failure: null,
		done: false,
		aside: null,
	};
	const on = (line: MoveLine) => {
		switch (line.event) {
			case "survey":
				o.onProgress?.({
					phase: "survey",
					files: 0,
					bytes: 0,
					total: line.files,
					totalBytes: line.bytes,
				});
				break;
			case "progress":
				o.onProgress?.({
					phase: "copy",
					files: line.files,
					bytes: line.bytes,
					total: line.total,
					totalBytes: line.totalBytes,
				});
				break;
			case "aside":
				got.aside = line.name;
				break;
			case "done":
				got.done = true;
				break;
			case "error":
				got.failure = new MoveFailed(line.code);
				break;
			case "stage":
				break;
		}
	};
	try {
		const out = await o.docker.runOnce({
			image: o.image,
			args: [],
			mounts: [
				{ type: "bind", source: dir, target: "/job", readOnly: false },
				...mounts.map((m) => ({ type: "bind" as const, ...m })),
			],
			user: o.who?.user ?? o.neoUser,
			...(o.who?.groupAdd.length
				? { groupAdd: o.who.groupAdd.map(String) }
				: {}),
			// a mover has no business with any network
			network: "none",
			confined: { memoryMiB: 512, pids: 128, cpus: 2 },
			labels: o.labels,
			name: `${o.name}-${step}`,
			stopGraceSec: 60,
			signal: o.signal,
			onLine: (text) => {
				const raw = (() => {
					try {
						return JSON.parse(text) as unknown;
					} catch {
						return null;
					}
				})();
				const parsed = MoveLine.safeParse(raw);
				// what is not an event is a traceback or noise; names of the owner's files must not reach the log, so none is kept
				if (parsed.success) on(parsed.data);
			},
		});
		if (o.signal.aborted) throw new MoveFailed("stopped");
		if (got.failure) throw got.failure;
		if (out.code !== 0 || !got.done)
			throw new MoveFailed(
				"filesystem",
				"The mover stopped without an answer.",
			);
		return { aside: got.aside };
	} finally {
		await rm(file, { force: true }).catch(() => undefined);
	}
}

/**
 * Moves the folder: one rename when both are on one file system, else copy (the container is the target's owner), check every file
 * (size and SHA-256 read back) and compare what the target holds with the source. The journal is in `<journalRoot>/<moveKey>`, so a move
 * that was stopped goes on where it was when the same two folders are moved again. The old folder is not touched here: `setAside` does
 * that, after the caller has switched what it stores.
 */
export async function runMove(plan: MovePlan, o: MoveRun): Promise<void> {
	const dir = join(o.journalRoot, moveKey(plan.from, plan.to));
	if (plan.sameFs) {
		const root = renameRoot(plan.from, plan.to);
		if (root === null) throw new MoveFailed("cross_device");
		const rel = (path: string) => path.slice(root.length + 1);
		const hostRoot = hostOf(plan.from).slice(
			0,
			hostOf(plan.from).length - (plan.from.path.length - root.length),
		);
		await worker(
			o,
			dir,
			{ mode: "rename", from: rel(plan.from.path), to: rel(plan.to.path) },
			[{ source: hostRoot, target: "/space", readOnly: false }],
			"rename",
		);
		return;
	}
	await worker(
		o,
		dir,
		{ mode: "move", pieces: plan.pieces, transforms: plan.transforms },
		[
			{ source: hostOf(plan.from), target: "/from", readOnly: true },
			{ source: hostOf(plan.to), target: "/to", readOnly: false },
		],
		"copy",
	);
}

/** The journal of a move that is done is not needed any more (a later move of the same two folders starts clean). */
export async function clearJournal(
	journalRoot: string,
	from: FolderEnd,
	to: FolderEnd,
): Promise<void> {
	await rm(join(journalRoot, moveKey(from, to)), {
		recursive: true,
		force: true,
	});
}

/** The job folder of a rename beside (the folder holds the input of one run only, and is removed after it). */
const asideDir = (o: MoveRun, path: string) =>
	join(
		o.journalRoot,
		`aside-${createHash("sha256").update(path).digest("hex").slice(0, 16)}`,
	);

/** `_old-<yyyymmdd>-<name>`: the old folder, beside itself. */
export const oldNameOf = (name: string, today: string): string =>
	`${OLD_PREFIX}${today}-${name}`;

/**
 * The old folder gets its `_old-` name beside itself (a container as its owner, with the parent mounted). Returns the name it got
 * (a number is added when that name is taken). Nothing is deleted, nothing is overwritten.
 */
export async function setAside(
	from: FolderEnd,
	o: MoveRun,
): Promise<{ oldName: string; oldPath: string }> {
	const name = basename(from.path);
	const dir = asideDir(o, from.path);
	const got = await worker(
		o,
		dir,
		{ mode: "aside", name, new: oldNameOf(name, o.today()) },
		[{ source: dirname(hostOf(from)), target: "/parent", readOnly: false }],
		"aside",
	).finally(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
	const oldName = got.aside ?? oldNameOf(name, o.today());
	return { oldName, oldPath: join(dirname(from.path), oldName) };
}

/**
 * An old folder gets its name back (an undo). The name is exact: the worker never numbers it. A folder with nothing in it (one that
 * Docker made for a bind whose folder was missing) is taken away; anything else in the way stops this with `name_taken` and nothing
 * moves. Returns the name the folder has now.
 */
export async function putBack(
	oldPath: string,
	originalName: string,
	end: Pick<FolderEnd, "host" | "path">,
	o: MoveRun,
): Promise<{ name: string }> {
	const dir = asideDir(o, oldPath);
	const got = await worker(
		o,
		dir,
		{
			mode: "aside",
			name: basename(oldPath),
			new: originalName,
			exact: true,
		},
		[
			{
				source: dirname(end.host ?? end.path),
				target: "/parent",
				readOnly: false,
			},
		],
		"back",
	).finally(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
	return { name: got.aside ?? originalName };
}

// ---- the old folders that were kept ----

const OLD_KEY = "storage.old";
const OldEntry = z.object({
	path: z.string().max(1000),
	at: z.number(),
	by: z.string().max(60),
});
export type OldEntry = z.infer<typeof OldEntry>;

export function readOld(db: Db): OldEntry[] {
	const row = db.select().from(setting).where(eq(setting.key, OLD_KEY)).get();
	const parsed = z.array(OldEntry).safeParse(row?.value);
	return parsed.success ? parsed.data : [];
}

/** Notes an old folder that was kept (the cleanup of the move tool reads the list, and removes nothing before 14 days). */
export function recordOld(db: Db, entry: OldEntry): void {
	const next = [
		...readOld(db).filter((e) => e.path !== entry.path),
		entry,
	].slice(-200);
	db.insert(setting)
		.values({ key: OLD_KEY, value: next, updatedAt: entry.at })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: next, updatedAt: entry.at },
		})
		.run();
}

/** Takes an old folder off the list (it was put back by an undo). */
export function forgetOld(db: Db, path: string, now: number): void {
	const next = readOld(db).filter((e) => e.path !== path);
	db.insert(setting)
		.values({ key: OLD_KEY, value: next, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: next, updatedAt: now },
		})
		.run();
}

// ---- "already moved on the NAS": the folder is the same at the new place ----

export interface SampleItem {
	rel: string;
	size: number;
	sha256: string;
}

export interface Fingerprint {
	files: number;
	bytes: number;
	sample: SampleItem[];
	resticCheck: "passed" | "failed" | null;
	at: number;
}

export interface TreeReader {
	/** The regular files below `path`, with their sizes. Links and special entries are not followed and not listed. */
	files(
		path: string,
		signal: AbortSignal,
	): AsyncIterable<{ rel: string; size: number }>;
	sha256(path: string, signal: AbortSignal): Promise<string>;
	/** `restic check` of the folder when it is a repository; null when it is not one or the check cannot be made. */
	resticCheck?(path: string): Promise<"passed" | "failed" | null>;
}

/** The files of a folder on this host, nothing followed. */
export const fsReader: TreeReader = {
	async *files(path, signal) {
		const stack: string[] = [""];
		while (stack.length > 0) {
			const rel = stack.pop() as string;
			const entries = await readdir(join(path, rel), { withFileTypes: true });
			for (const entry of entries) {
				if (signal.aborted) throw new MoveFailed("stopped");
				const below = rel ? `${rel}/${entry.name}` : entry.name;
				if (entry.isDirectory()) stack.push(below);
				else if (entry.isFile()) {
					const info = await lstat(join(path, below));
					if (info.isFile()) yield { rel: below, size: info.size };
				}
			}
		}
	},
	async sha256(path, signal) {
		const hash = createHash("sha256");
		const stream = createReadStream(path, { flags: "r" });
		const stop = () => stream.destroy(new MoveFailed("stopped"));
		signal.addEventListener("abort", stop, { once: true });
		try {
			for await (const block of stream) hash.update(block as Buffer);
		} finally {
			signal.removeEventListener("abort", stop);
		}
		return hash.digest("hex");
	},
};

const SAMPLE_ALL = 2000;
const SAMPLE_HASHED = 1000;
const SAMPLE_LARGEST = 20;

/** The files whose checksums are taken: all of them up to 2,000, else 1,000 chosen by a stable hash of the path and the 20 largest. */
export function sampleOf(
	list: { rel: string; size: number }[],
): { rel: string; size: number }[] {
	if (list.length <= SAMPLE_ALL)
		return [...list].sort((a, b) => (a.rel < b.rel ? -1 : 1));
	const key = (rel: string) => createHash("sha256").update(rel).digest("hex");
	const byHash = [...list]
		.map((f) => ({ f, k: key(f.rel) }))
		.sort((a, b) => (a.k < b.k ? -1 : 1))
		.slice(0, SAMPLE_HASHED)
		.map((x) => x.f);
	const largest = [...list]
		.sort((a, b) => b.size - a.size || (a.rel < b.rel ? -1 : 1))
		.slice(0, SAMPLE_LARGEST);
	const chosen = new Map<string, { rel: string; size: number }>();
	for (const f of [...byHash, ...largest]) chosen.set(f.rel, f);
	return [...chosen.values()].sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

export async function fingerprint(
	path: string,
	o: { reader: TreeReader; signal: AbortSignal; now?: () => number },
): Promise<Fingerprint> {
	const list: { rel: string; size: number }[] = [];
	let bytes = 0;
	for await (const file of o.reader.files(path, o.signal)) {
		list.push(file);
		bytes += file.size;
	}
	const sample: SampleItem[] = [];
	for (const file of sampleOf(list))
		sample.push({
			...file,
			sha256: await o.reader.sha256(join(path, file.rel), o.signal),
		});
	return {
		files: list.length,
		bytes,
		sample,
		resticCheck: (await o.reader.resticCheck?.(path)) ?? null,
		at: (o.now ?? Date.now)(),
	};
}

/**
 * Whether the folder at the new place is the one that was fingerprinted before: the same count, the same size, the same files in the
 * sample with the same checksums, and a repository that passes its check. The problems are counts, never names (job logs are read by
 * API tokens and the Assistant).
 */
export function samePlace(
	before: Fingerprint,
	after: Fingerprint,
): { ok: boolean; problems: string[] } {
	const problems: string[] = [];
	if (before.files !== after.files)
		problems.push(
			`${before.files} files before, ${after.files} at the new place`,
		);
	if (before.bytes !== after.bytes)
		problems.push(
			`${before.bytes} bytes before, ${after.bytes} at the new place`,
		);
	const now = new Map(after.sample.map((s) => [s.rel, s]));
	let missing = 0;
	let size = 0;
	let hash = 0;
	for (const item of before.sample) {
		const found = now.get(item.rel);
		if (!found) missing += 1;
		else if (found.size !== item.size) size += 1;
		else if (found.sha256 !== item.sha256) hash += 1;
	}
	if (missing)
		problems.push(`${missing} checked files are missing at the new place`);
	if (size)
		problems.push(`${size} checked files have another size at the new place`);
	if (hash) problems.push(`${hash} checked files differ at the new place`);
	if (before.sample.length !== after.sample.length && missing === 0)
		problems.push("a different set of files was checked");
	if (after.resticCheck === "failed")
		problems.push(
			"the backup repository does not pass its check at the new place",
		);
	else if (before.resticCheck === "passed" && after.resticCheck !== "passed")
		problems.push("the backup repository was not checked at the new place");
	return { ok: problems.length === 0, problems };
}

// ---- which NAS has a panel of its own ----

const PANELS_KEY = "storage.nasPanels";
const Panels = z.record(z.string(), NasPanel);

/** NFS server (lower case) to what the owner said it is. Read tolerantly: a row that is not this reads as nothing set. */
export function readNasPanels(db: Db): Record<string, NasPanel> {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, PANELS_KEY))
		.get();
	const parsed = Panels.safeParse(row?.value);
	return parsed.success ? parsed.data : {};
}

export function writeNasPanel(
	db: Db,
	server: string,
	kind: NasPanel,
	now: number,
): void {
	const name = NfsServer.safeParse(server.trim().toLowerCase());
	if (!name.success)
		throw new NeoError("INVALID", "That is not the name or address of a NAS.");
	const value = { ...readNasPanels(db), [name.data]: NasPanel.parse(kind) };
	db.insert(setting)
		.values({ key: PANELS_KEY, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}

/**
 * Whether to suggest the NAS's own panel for a move: only when the folder is over 5 GB or crosses shares, and both ends are shares of
 * one NFS server the owner marked as having a panel. A home folder or local end never gets the suggestion. The caller always offers
 * "Ignore, copy anyway" next to it.
 */
export function suggestPanel(
	plan: Pick<MovePlan, "from" | "to" | "bytes">,
	o: {
		fromShare: NasMount | null;
		toShare: NasMount | null;
		panels: Record<string, NasPanel>;
	},
): boolean {
	if (plan.from.kind !== "share" || plan.to.kind !== "share") return false;
	const { fromShare, toShare } = o;
	if (!fromShare || !toShare) return false;
	const server = fromShare.spec.server.toLowerCase();
	if (server !== toShare.spec.server.toLowerCase()) return false;
	const kind = o.panels[server];
	if (kind === undefined || kind === "none") return false;
	return plan.bytes > PANEL_BYTES || fromShare.spec.name !== toShare.spec.name;
}

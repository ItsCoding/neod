import { lstat, mkdir, readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import {
	MountName,
	type NasMount,
	NeoError,
	NOTES_NAS_FOLDER,
	NOTES_NAS_PATH,
	type NotesShares,
	NotesStorageSettings,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { findMount, isShareFolder, trimSlash } from "../mountinfo.js";
import { DeadlineError, within } from "../storage/browse.js";
import type { InUseCheck, StorageService } from "../storage/service.js";
import { createFlights } from "./flight.js";

// Where the notes' files and JSON backups live (docs/superpowers/specs/notes-N2-as-built.md).
//
//   nas          NOTES_NAS_PATH       the chosen share's neo-notes folder, bind-mounted there by the root helper
//   local        <localDir>           no share chosen: the local data directory, with a warning
//   down         (no path)            a share IS chosen but is not usable: never replaced by a local directory
//   unconfigured (no path)            no share chosen and no local directory
//
// The rule from the stacks (nas.ts): a share that is not mounted is "down", and a missing mount must never turn into an
// empty local directory. Everything below `root` is made from validated segments, one level at a time, and a symbolic link
// where a folder should be is refused.

export const NOTES_DIR = NOTES_NAS_FOLDER;
export const FILES_DIR = "files";
export const TMP_DIR = ".tmp";
/**
 * Where what the database does not know is put aside, below `<root>/.orphaned/<timestamp>/`: copies of pages, and
 * attachments. A database that was reinstalled or restored from an older copy does not know files that are still wanted, so
 * neod never deletes them. Only the owner removes them.
 */
export const ORPHANED = ".orphaned";
const SETTING_KEY = "notes.storage";
/** Bound of one status call on the share (a hung NFS server must not hang neo). */
const FILE_DEADLINE_MS = 8000;

/** What the notes need from the NAS storage service. */
export type NotesNas = Pick<StorageService, "list" | "pathOf">;

/**
 * The Notes folder of the chosen share as the neo process sees it: the root helper bind-mounts `<share>/neo-notes` onto one fixed
 * path under neo's own state (`notes.bind.start`), so `neo.service` needs no write access to `/mnt/neo`. The mount table of this
 * process (`/proc/self/mountinfo`, a read that cannot hang) decides whether it is there: an unmounted target is an empty local
 * folder, which must never be mistaken for the share.
 */
export interface NotesBind {
	path: string;
	/** The text of `/proc/self/mountinfo`. */
	mountinfo(): Promise<string>;
	/** Called when the bind is missing although the share is mounted: the caller may ask the helper to bind it again. */
	request?(): void;
}

export const procNotesBind = (request?: () => void): NotesBind => ({
	path: NOTES_NAS_PATH,
	mountinfo: () => readFile("/proc/self/mountinfo", "utf8"),
	request,
});

export interface NotesStorageDeps {
	db: Db;
	/** The NAS storage service; null when this host has none (a chosen share is then `down`). */
	nas: NotesNas | null;
	/** The bind of the chosen share's folder; absent: this host cannot keep the files on a share (a chosen one is `down`). */
	bind?: NotesBind | null;
	/** The local fallback folder (`/var/lib/neo/notes`); null: there is none. */
	localDir: string | null;
}

export type NotesRootKind = "nas" | "local" | "down" | "unconfigured";

export interface NotesRoot {
	kind: NotesRootKind;
	/** Present for `nas` and `local` only. */
	root?: string;
	share?: string;
	warning?: string;
}

type StoredChoice =
	| { state: "none" }
	| { state: "share"; share: MountName }
	| { state: "invalid" };

function readChoice(db: Db): StoredChoice {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, SETTING_KEY))
		.get();
	if (!row) return { state: "none" };
	const parsed = NotesStorageSettings.safeParse(row.value);
	if (!parsed.success) return { state: "invalid" };
	return parsed.data.share === null
		? { state: "none" }
		: { state: "share", share: parsed.data.share };
}

export function readNotesStorageSettings(db: Db): NotesStorageSettings {
	const choice = readChoice(db);
	return { share: choice.state === "share" ? choice.share : null };
}

/** The reason a share cannot hold the notes, or null. */
function shareProblem(share: NasMount): string | null {
	if (!share.purposes.includes("docker"))
		return `The NAS share ${share.spec.name} is not set up for Docker (Disk > NAS shares, purpose Docker)`;
	if (share.spec.readOnly)
		return `The NAS share ${share.spec.name} is read-only`;
	return null;
}

/**
 * Chooses the NAS share for the notes (null: no share, local directory). The share must exist, be writable and be set
 * up for Docker, like the shares of the stacks.
 */
export async function chooseNotesShare(
	deps: Pick<NotesStorageDeps, "db" | "nas">,
	share: string | null,
	now: number,
	/** Runs right before the choice is stored, with nothing awaited in between (it may throw to refuse). */
	beforeStore?: () => void,
): Promise<NotesStorageSettings> {
	if (share !== null) {
		const name = MountName.safeParse(share);
		if (!name.success || !deps.nas)
			throw new NeoError("NOT_FOUND", `There is no NAS share ${share}`);
		const found = (await deps.nas.list()).find(
			(s) => s.spec.name === name.data && s.foreign !== true,
		);
		if (!found)
			throw new NeoError("NOT_FOUND", `There is no NAS share ${share}`);
		const problem = shareProblem(found);
		if (problem) throw new NeoError("INVALID", problem);
	}
	beforeStore?.();
	return storeNotesShare(deps.db, share, now);
}

/** Writes the choice without any check (the checks are `chooseNotesShare`'s; this also puts back an earlier choice). */
export function storeNotesShare(
	db: Db,
	share: string | null,
	now: number,
): NotesStorageSettings {
	const value = NotesStorageSettings.parse({ share });
	db.insert(setting)
		.values({ key: SETTING_KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
	return value;
}

/**
 * The shares `chooseNotesShare` would accept (writable, set up for Docker, ours), and the one chosen now. A list that
 * cannot be read is an empty one: nothing can be chosen blind.
 */
export async function listNotesShares(
	deps: Pick<NotesStorageDeps, "db" | "nas">,
): Promise<NotesShares> {
	const chosen = readNotesStorageSettings(deps.db).share;
	let mounts: NasMount[] = [];
	try {
		mounts = deps.nas ? await deps.nas.list() : [];
	} catch {
		mounts = [];
	}
	return {
		chosen,
		shares: mounts
			.filter((m) => m.foreign !== true && shareProblem(m) === null)
			.map((m) => ({
				name: m.spec.name,
				mounted: m.status.state === "mounted",
			})),
	};
}

/** For `StorageService.registerUser`: the chosen share cannot be unmounted or removed while the notes use it. */
export function notesShareUser(db: Db): InUseCheck {
	return async (name) => {
		const choice = readChoice(db);
		return choice.state === "share" && choice.share === name
			? ["Notes keeps its files and JSON backups on it"]
			: [];
	};
}

/**
 * Whether `now` (the root resolved again) is still the storage `began` was resolved on. Every share is bound onto the same
 * path, so the share's name is part of it. Work that found a file missing, or wrote one, only knows that about `began`.
 */
export function isSameStorage(
	began: NotesRoot,
	now: NotesRoot | null,
): boolean {
	return (
		now !== null &&
		now.kind === began.kind &&
		now.root === began.root &&
		now.share === began.share
	);
}

const down = (share: string | undefined, why: string): NotesRoot => ({
	kind: "down",
	...(share === undefined ? {} : { share }),
	warning: why,
});

export async function resolveNotesRoot(
	deps: NotesStorageDeps,
): Promise<NotesRoot> {
	const choice = readChoice(deps.db);
	if (choice.state === "invalid")
		return down(
			undefined,
			"The stored Notes storage setting is not valid; choose the NAS share again",
		);
	if (choice.state === "none") {
		if (deps.localDir === null)
			return {
				kind: "unconfigured",
				warning: "Notes storage is not set up",
			};
		return {
			kind: "local",
			root: deps.localDir,
			warning:
				"No NAS share is chosen: attachments and JSON backups are kept on this machine's disk only",
		};
	}
	const name = choice.share;
	if (!deps.nas) return down(name, `The NAS share ${name} is not available`);
	let mounts: NasMount[];
	try {
		mounts = await deps.nas.list();
	} catch {
		return down(name, `The state of the NAS share ${name} is not known`);
	}
	const share = mounts.find((m) => m.spec.name === name && m.foreign !== true);
	if (!share) return down(name, `There is no NAS share ${name} any more`);
	const problem = shareProblem(share);
	if (problem) return down(name, problem);
	if (share.status.state !== "mounted")
		return down(
			name,
			`The NAS share ${name} is not mounted; Notes keeps working from the database and the files and copies wait for it`,
		);
	if (!deps.bind)
		return down(name, "This host cannot keep the Notes files on a NAS share");
	let table: string;
	try {
		table = await within(deps.bind.mountinfo(), FILE_DEADLINE_MS);
	} catch {
		return down(name, "The mounts of this process cannot be read");
	}
	const bound = findMount(table, deps.bind.path);
	const source = `${share.spec.server}:${trimSlash(share.spec.export)}`;
	// The folder must be this share's: an NFS mount whose source (as the kernel prints it) is `<export>/neo-notes`. Anything else
	// (no mount, a stale one of another share) is a plain local folder or the wrong data and is never used.
	if (!isShareFolder(bound, source)) {
		deps.bind.request?.();
		return down(
			name,
			`The Notes folder of the NAS share ${name} is not mounted (yet); files and copies wait for it`,
		);
	}
	return { kind: "nas", root: deps.bind.path, share: name };
}

const SEGMENT = /^[^\0/\\]{1,255}$/;

/** `root` plus plain segments; refuses `.`, `..`, empty, absolute and over-long segments or any separator. */
export function joinInside(root: string, ...segments: string[]): string {
	for (const s of segments)
		if (s === "." || s === ".." || !SEGMENT.test(s))
			throw new NeoError("INVALID", "That path segment is not allowed");
	return join(root, ...segments);
}

/**
 * Makes `root/<segments...>` one level at a time, mode 0700. A level that exists must be a real folder: a symbolic link
 * (or a file) is refused instead of followed. Returns the path.
 */
export async function ensureDirChain(
	root: string,
	segments: string[],
): Promise<string> {
	let current = root;
	for (const segment of segments) {
		const next = joinInside(current, segment);
		let info: Awaited<ReturnType<typeof lstat>> | null = null;
		try {
			info = await lstat(next);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (info === null) {
			try {
				await mkdir(next, { mode: 0o700 });
			} catch (error) {
				// somebody else made it a moment ago (two uploads at once): it must still be a real folder
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				info = await lstat(next);
			}
		}
		if (info !== null && (info.isSymbolicLink() || !info.isDirectory())) {
			throw new NeoError(
				"INVALID",
				"A folder of the notes storage is a link or a file; refusing to use it",
			);
		}
		current = next;
	}
	return current;
}

/** One call at a time per root that touches the share: a hung server must not leave a thread per caller behind. */
const flights = createFlights(FILE_DEADLINE_MS);

async function makeDirs(resolved: NotesRoot): Promise<void> {
	const root = resolved.root as string;
	if (resolved.kind === "local") {
		await mkdir(root, { recursive: true, mode: 0o700 });
	} else {
		// On a share the root is the bound folder and must already be there: a share that is gone is an error, never a new local folder.
		const info = await lstat(root);
		if (!info.isDirectory() || info.isSymbolicLink())
			throw new NeoError(
				"UNAVAILABLE",
				"The Notes folder of the share is not a folder",
			);
	}
	await ensureDirChain(root, [FILES_DIR]);
	await ensureDirChain(root, [TMP_DIR]);
}

/**
 * Checks the root and makes `files/` and `.tmp/` in it. On a share this is one bounded call at a time: while the last one is
 * still stuck in the file system (a hung server), callers fail at once with UNAVAILABLE instead of stacking more.
 * `work` is the file system part (tests replace it).
 */
export async function ensureDirs(
	resolved: NotesRoot,
	work: (resolved: NotesRoot) => Promise<void> = makeDirs,
): Promise<void> {
	if (resolved.kind !== "nas" && resolved.kind !== "local")
		throw new NeoError("UNAVAILABLE", resolved.warning ?? "No notes storage");
	if (resolved.kind === "local") return work(resolved);
	await onShare(resolved, "dirs", work);
}

/**
 * A call on the share through its single-flight. One slot per kind of call (`dirs`, `lstat`): a caller that joins a running
 * call gets that call's answer, so two different jobs must never share a slot (an upload whose directory check joined a
 * plain `lstat` would skip making `files/` and `.tmp/`).
 */
async function onShare(
	resolved: NotesRoot,
	kind: "dirs" | "lstat",
	work: (resolved: NotesRoot) => Promise<void>,
): Promise<void> {
	try {
		await flights(`${resolved.root as string}#${kind}`).run(() =>
			work(resolved),
		);
	} catch (error) {
		if (error instanceof NeoError) throw error;
		if (error instanceof DeadlineError)
			throw new NeoError("UNAVAILABLE", "The NAS share is not answering");
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		// An export that squashes root (or maps every user to an account that cannot write there) accepts the mount and refuses
		// every write. Said as it is, not as a general failure.
		if (code === "EACCES" || code === "EPERM" || code === "EROFS")
			throw new NeoError(
				"UNAVAILABLE",
				"The NAS share does not let neod write in the Notes folder (the export must allow the neo user, for example by mapping all users to one account)",
			);
		throw error;
	}
}

/**
 * Whether the share answers a `lstat` of the root, through the same one-at-a-time gate as `ensureDirs`. Every path that is about
 * to touch the share (reading a file, deleting, the sweep) asks first, so a hung server costs one stuck thread, not one per request.
 * Throws UNAVAILABLE when it does not; the local directory needs no such check.
 */
export async function rootAnswers(resolved: NotesRoot): Promise<void> {
	if (resolved.kind !== "nas") return;
	await onShare(resolved, "lstat", async (r) => {
		const info = await lstat(r.root as string);
		if (!info.isDirectory() || info.isSymbolicLink())
			throw new NeoError(
				"UNAVAILABLE",
				"The Notes folder of the share is not a folder",
			);
	});
}

/** Free bytes of the file system under `path`, or null when it cannot be asked (or the last ask has not come back). */
export async function freeBytes(
	path: string,
	ask: (
		path: string,
	) => Promise<{ bavail: bigint | number; bsize: bigint | number }> = (p) =>
		statfs(p),
): Promise<number | null> {
	try {
		const fs = await flights(`statfs:${path}`).run(() => ask(path));
		return Number(fs.bavail) * Number(fs.bsize);
	} catch {
		return null;
	}
}

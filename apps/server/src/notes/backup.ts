import { createHash, randomBytes } from "node:crypto";
import {
	type FileHandle,
	lstat,
	open,
	readdir,
	readFile,
	rename,
	rmdir,
	unlink,
} from "node:fs/promises";
import { basename, join } from "node:path";
import type { NotesBackupStatus } from "@neo/shared";
import {
	attachmentIdsOf,
	checkContent,
	checkReadable,
	parseBackup,
	serializeBackup,
} from "./backup-format.js";
import {
	createUnanswered,
	MAX_UNANSWERED,
	Unanswered,
	type Work,
} from "./backup-unanswered.js";
import type {
	NoteContentSource,
	NoteTreeNode,
	NoteTreeReader,
} from "./ports.js";
import { stripUnsafe } from "./sniff.js";
import {
	ensureDirChain,
	ensureDirs,
	FILES_DIR,
	freeBytes,
	isSameStorage,
	joinInside,
	type NotesRoot,
	ORPHANED,
	TMP_DIR,
} from "./storage.js";

export { ORPHANED };

// The backup copy of every page (docs/superpowers/specs/notes-N2-as-built.md, notes-backup-json-as-built.md): one JSON file per
// page that holds the editor's Plate/Slate node tree exactly as it is (backup-format.ts), written from the database to the notes
// root. The writer never reads a page back into the database. Editing never waits for it. A note is exported 5 s after its last change (at most 60 s after
// its first), renames and moves are applied by comparing where each exported note is with where the tree says it
// belongs, and a failure (share down, unreadable note) keeps the note pending and retries with a growing delay.
//
// What is where is remembered in `<root>/.neo-backup-manifest.json` (note id -> path and content hash), so that a restart
// still knows which file belongs to which note. A file is only ever deleted when the manifest names it for a note that
// was explicitly scheduled and is gone from the tree: a tree that looks empty deletes nothing by itself.
//
// Older builds wrote a Markdown copy (`<title>.md`) instead. Those files are still named by the manifest ("legacy" entries):
// the first run that writes the JSON of such a page also retires the `.md`: moved to `.orphaned/` (changed or not, never
// deleted), after the JSON has been read back from the share. A file that is already at the place a page is written to and is
// not what the manifest says (changed by hand, written by another database), or is what it says but from a later state of the
// page than this database had when the process started (a database restored from an older copy), is set aside in
// `.orphaned/` first, never overwritten.
//
// A share that hangs: every file call has a deadline, and the calls past it that have not come back are counted across runs
// (backup-unanswered.ts). After such a call the share is asked once whether it still answers: no ends the run, yes fails only
// that page, which then goes to the end of the next run. At MAX_UNANSWERED calls out, no run starts until one is back.

const MANIFEST = ".neo-backup-manifest.json";
const TRASH = ".trash";
const MAX_SEGMENT_BYTES = 120;
/** At most this many manifest entries are retired in one start (the rest on the next one). */
const MAX_RETIRED_PER_START = 2000;
/** A copy larger than this is never read back to prove that it is ours; it is left alone. */
const MAX_PROVEN_BYTES = 64 * 1024 * 1024;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export interface BackupTimers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export interface BackupDeps {
	tree: NoteTreeReader;
	content: NoteContentSource;
	/** Finds an attachment's names, for the list of attachments in each backup file. */
	files: {
		lookup(
			fileId: string,
		): { name: string; storedName: string; mime?: string } | null;
	};
	/** The current storage root (`resolveNotesRoot` bound to its deps). */
	root: () => Promise<NotesRoot>;
	/**
	 * Whether the database positively records this id as deleted for good. Only the copy of such an id is deleted from the
	 * share; the copy of any other id the tree lacks (a restored or reinstalled database) is moved to `.orphaned/`.
	 */
	deleted?: { has(id: string): boolean };
	clock: () => number;
	timers?: BackupTimers;
	debounceMs?: number;
	maxWaitMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	/** Bound of one file system call. */
	fileDeadlineMs?: number;
	/** Whether the storage under `root` still answers (tests); by default a `statfs` of it under a deadline. */
	answers?: (root: string) => Promise<boolean>;
	onError?: (what: string, error: unknown) => void;
}

export interface BackupWriter {
	/** Marks a note (page, folder or one that is gone) for export after the debounce time. */
	schedule(noteId: string): void;
	/** Marks every page; unchanged ones are skipped by their hash. */
	scheduleAll(): void;
	/** Exports everything pending now. Does not throw; failures stay pending (see `status`). */
	flushAll(): Promise<void>;
	/** Resolves when no export is running or queued. */
	whenIdle(): Promise<void>;
	status(): NotesBackupStatus;
	/** Since when every run has left something not backed up; null when the last one got everything through. */
	failingSince(): number | null;
	/** Cancels the timers (pending notes stay in memory only). */
	stop(): void;
}

// ---- paths ----

function cutBytes(text: string, max: number): string {
	let out = "";
	let bytes = 0;
	for (const ch of text) {
		const n = Buffer.byteLength(ch);
		if (bytes + n > max) break;
		out += ch;
		bytes += n;
	}
	return out;
}

/** A note title as one path segment: no separators or characters Windows refuses, no leading dot, at most 120 bytes. */
export function segmentOf(title: string): string {
	let s = stripUnsafe(title.normalize("NFC"))
		.replace(/[/\\:*?"<>|]/g, "_")
		.replace(/\s+/g, " ")
		.trim();
	const tidy = (v: string) => v.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
	s = tidy(s);
	if (s === "") return "Untitled";
	if (RESERVED.test(s)) s = `_${s}`;
	s = tidy(cutBytes(s, MAX_SEGMENT_BYTES));
	return s === "" ? "Untitled" : s;
}

/**
 * Where each page is exported: the path segments below the root, the last one the file name. Folders become folders,
 * names that collide (also by case) get " (2)", " (3)" in the order of the note ids, a top-level folder called `files`
 * is renamed (the attachments live there), and trashed notes (or notes below a trashed folder) go under `.trash`.
 */
export function exportPaths(nodes: NoteTreeNode[]): Map<string, string[]> {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const pages = nodes
		.filter((n) => n.kind === "page")
		.sort((a, b) => (a.id < b.id ? -1 : 1));
	const parents = new Map<string, { dirs: string[]; trashed: boolean }>();
	for (const page of pages) {
		const seen = new Set([page.id]);
		const chain: NoteTreeNode[] = [];
		let trashed = page.trashedAt !== null;
		let cur = page.parentId;
		while (cur !== null && !seen.has(cur) && chain.length < 64) {
			const parent = byId.get(cur);
			if (!parent) break;
			seen.add(cur);
			if (parent.trashedAt !== null) trashed = true;
			chain.unshift(parent);
			cur = parent.parentId;
		}
		const dirs = chain.map((f) => segmentOf(f.title));
		if (!trashed && dirs[0] !== undefined && dirs[0].toLowerCase() === "files")
			dirs[0] = `${dirs[0]} (notes)`;
		parents.set(page.id, { dirs: trashed ? [TRASH, ...dirs] : dirs, trashed });
	}
	// every folder path that some page needs: a file may not take such a name
	const dirPaths = new Set<string>();
	for (const { dirs } of parents.values())
		for (let i = 1; i <= dirs.length; i++)
			dirPaths.add(dirs.slice(0, i).join("/").toLowerCase());
	const used = new Set<string>();
	const out = new Map<string, string[]>();
	for (const page of pages) {
		const { dirs } = parents.get(page.id) as { dirs: string[] };
		const base = segmentOf(page.title);
		let n = 1;
		let candidate: string;
		for (;;) {
			candidate = `${n === 1 ? base : `${base} (${n})`}.json`;
			const full = [...dirs, candidate].join("/").toLowerCase();
			if (!used.has(full) && !dirPaths.has(full)) {
				used.add(full);
				break;
			}
			n++;
		}
		out.set(page.id, [...dirs, candidate]);
	}
	return out;
}

/** A page whose content cannot be a backup (not a failure of the share or the stores: it is not retried by the backoff). */
class Unbackupable extends Error {}

/** The storage a run began on is not the one there now. */
class StorageChanged extends Error {}

// ---- the manifest ----

interface Manifest {
	version: 1;
	notes: Record<string, { path: string; hash: string }>;
}

/**
 * A path a manifest line may name: backup files in the export tree (`.json`, or `.md` for the copies of older builds). Never
 * the attachments (`files/`), the temporary folder, the manifest itself or anything else: a line that names such a path is
 * dropped as if it were not there, so a tampered manifest cannot make the writer move or delete what it did not write.
 */
export function manifestPathOk(path: string): boolean {
	const segments = path.split("/");
	const first = segments[0] ?? "";
	if (segments.length === 0 || segments.length > 40) return false;
	if (
		first === FILES_DIR ||
		first === TMP_DIR ||
		first === ORPHANED ||
		path === MANIFEST
	)
		return false;
	const last = segments[segments.length - 1] ?? "";
	if (!last.endsWith(".json") && !last.endsWith(".md")) return false;
	return segments.every(
		(seg) => seg !== "" && seg !== "." && seg !== ".." && !/[\0\\]/.test(seg),
	);
}

/** A manifest entry of an older build: the Markdown copy of a page. */
const isLegacy = (path: string): boolean => path.endsWith(".md");

/** A list of another version than this one writes. */
class OtherVersion extends Error {}

/**
 * Throws a SyntaxError for a file that is not a list (a damaged or half-written one must not count as an empty list), and
 * `OtherVersion` for a list in another form: read as this one, lines would be dropped and the file written over.
 */
function parseManifest(text: string): Manifest {
	const raw = JSON.parse(text) as { version?: unknown; notes?: unknown } | null;
	if (raw !== null && raw.version !== undefined && raw.version !== 1)
		throw new OtherVersion();
	if (
		typeof raw?.notes !== "object" ||
		raw.notes === null ||
		Array.isArray(raw.notes)
	)
		throw new SyntaxError("no list in it");
	const notes: Manifest["notes"] = {};
	for (const [id, entry] of Object.entries(raw.notes)) {
		const e = entry as { path?: unknown; hash?: unknown };
		if (
			typeof e?.path === "string" &&
			typeof e.hash === "string" &&
			/^[0-9a-f]{64}$/.test(e.hash) &&
			manifestPathOk(e.path)
		)
			notes[id] = { path: e.path, hash: e.hash };
	}
	return { version: 1, notes };
}

const defaultTimers: BackupTimers = {
	set(fn, ms) {
		const handle = setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clear(handle) {
		clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
};

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : "unknown error";

/** What the owner can do about calls on `place` that stay out. */
const advice = (place: string): string =>
	`If this stays, restart ${place.startsWith("the NAS") ? "the NAS or neod" : "neod"}`;

// ---- the writer ----

export function createBackupWriter(deps: BackupDeps): BackupWriter {
	const timers = deps.timers ?? defaultTimers;
	const debounceMs = deps.debounceMs ?? 5000;
	const maxWaitMs = deps.maxWaitMs ?? 60_000;
	const baseBackoff = deps.baseBackoffMs ?? 5000;
	const maxBackoff = deps.maxBackoffMs ?? 300_000;
	const calls = createUnanswered(deps.fileDeadlineMs ?? 8000);
	const { io } = calls;
	const answers =
		deps.answers ?? (async (root: string) => (await freeBytes(root)) !== null);
	/**
	 * `open` under the deadline. A handle that arrives after it has no owner any more, so it is closed here, and the file the
	 * call made (`made`, for `wx`) is removed again: nothing else ever cleans `.tmp/` of these.
	 */
	const ioOpen = (call: Promise<FileHandle>, made?: string) =>
		calls.ioLate(call, async (late, work) => {
			// always closed; counted like every call of the writer
			await quietly(late.close(), work).catch(() => {});
			if (made) await removeTemporary(made, work).catch(() => {});
		});
	/** A clean-up call: its failure does not matter, unless it did not answer (that one is counted and must be heard). */
	const quietly = (call: Promise<unknown>, work?: Work): Promise<void> =>
		io(call, work).then(
			() => {},
			(error) => {
				if (error instanceof Unanswered) throw error;
			},
		);
	/** Removes a temporary file, unless as many calls are out as there may be: then a later run removes it. */
	const removeTemporary = async (path: string, work?: Work): Promise<void> => {
		if (work && calls.count() >= MAX_UNANSWERED) return;
		await quietly(unlink(path), work);
	};
	/**
	 * Tidies up after a failure. Behind a call that did not answer, only once it is back (a hung share gets no more calls),
	 * and then for the same page and files (`work`), whatever the writer is doing by that time.
	 */
	async function tidyAfter(
		error: unknown,
		tidy: (work?: Work) => Promise<unknown>,
	) {
		if (error instanceof Unanswered)
			void error.back.then(() => tidy(error.work)).catch(() => {});
		else await tidy();
	}
	/** Whether something is at `path`. Only "not found" means no: any other failure is thrown, never taken for a free place. */
	const exists = (path: string): Promise<boolean> =>
		io(lstat(path)).then(
			() => true,
			(e: NodeJS.ErrnoException) => {
				if (e.code === "ENOENT") return false;
				throw e;
			},
		);

	const pending = new Set<string>();
	let inflight = new Set<string>();
	let timer: unknown = null;
	let firstAt: number | null = null;
	let failures = 0;
	let lastOk: number | null = null;
	let lastError: string | null = null;
	let stopped = false;
	/** After a failure: no new attempt at what failed before this time (see `armForPending`). */
	let notBefore = 0;
	/** The pages that failed in the last run, and whether that run could not go through at all. */
	let failing = new Set<string>();
	let down = false;
	let failingSince: number | null = null;
	/** Set by `scheduleAll`: the next run also removes the copies of notes that no longer exist (see `runBatch`). */
	let reconcile = false;
	let tail: Promise<unknown> = Promise.resolve();
	/** The list of the storage it was read from; `dirty` until what a run changed in it has been saved. */
	let manifest: { key: string; data: Manifest; dirty: boolean } | null = null;
	/** Pages whose last attempt did not answer in time: they go after all others in the next run. */
	const late = new Set<string>();
	/**
	 * What a run was putting where for a page, until the list says so. A write or a move that did not answer can land after
	 * its run ended: without this no list would name that file, and a later delete or rename would leave it behind.
	 */
	const unsure = new Map<
		string,
		{ storage: string; path: string; hash: string }
	>();
	/** Pages whose content cannot be written as a backup (too deep, too large): reported by `status`, not retried by the backoff. */
	const skipped = new Map<string, string>();
	/**
	 * The `updatedAt` of each page when this process first saw it (set by `scheduleAll`, before anybody can edit), until the
	 * page has been written or confirmed. Edits move the page's own `updatedAt` forward, which must not make a file from a
	 * later state (the share is newer than a restored database) look older.
	 */
	const baseline = new Map<string, number>();

	const disarm = () => {
		if (timer !== null) timers.clear(timer);
		timer = null;
	};
	const arm = (ms: number) => {
		if (stopped) return;
		disarm();
		timer = timers.set(() => {
			timer = null;
			void enqueue();
		}, ms);
	};

	// -- files --

	/** The folder `root/<dirs>` if it exists as real folders all the way, else null. */
	async function existingDir(
		root: string,
		dirs: string[],
	): Promise<string | null> {
		let cur = root;
		for (const d of dirs) {
			cur = joinInside(cur, d);
			try {
				const info = await io(lstat(cur));
				if (info.isSymbolicLink() || !info.isDirectory())
					throw new Error("A folder of the notes storage is a link or a file");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		}
		return cur;
	}

	async function prune(root: string, dirs: string[]) {
		for (let i = dirs.length; i >= 1; i--) {
			try {
				await io(rmdir(join(root, ...dirs.slice(0, i))));
			} catch (error) {
				if (error instanceof Unanswered) throw error;
				return; // not empty, not there, or not a plain folder: stop
			}
		}
	}

	async function loadManifest(
		root: string,
		resolved: NotesRoot,
		waiting: () => Error,
	): Promise<NonNullable<typeof manifest>> {
		const kind = resolved.kind;
		// every share is bound onto the same path, so the path alone does not say whose list this is
		const key = `${kind}:${resolved.share ?? ""}:${root}`;
		if (manifest?.key === key) return manifest;
		calls.workOn([MANIFEST]);
		if (calls.holds([MANIFEST])) throw waiting();
		let data: Manifest = { version: 1, notes: {} };
		try {
			data = parseManifest(await io(readFile(join(root, MANIFEST), "utf8")));
		} catch (error) {
			// Only "there is none yet" starts empty. A list that is there but cannot be read (a share that answers badly) must
			// not count as empty: the run would write a second copy of every page and then save the empty list over the real one.
			// A list that does not answer is not one to move away, so it is said as it is.
			if (error instanceof Unanswered) throw error;
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") {
				// never the parser's own message: it quotes the file
				const why =
					error instanceof SyntaxError
						? "damaged or half-written"
						: error instanceof OtherVersion
							? "written by another version of neod"
							: (code ?? messageOf(error));
				// the owner's way out: Files opens the share, but not neod's own folder
				const move =
					kind === "nas"
						? 'move that file away in Files (it is in the share\'s neo-notes folder; turn on "Show hidden files")'
						: `move ${join(root, MANIFEST)} away in a root shell on this machine (Files does not open that folder)`;
				throw new Error(
					`The backup stopped: its list of files (${MANIFEST}) could not be read (${why}). neod tries again. ${error instanceof OtherVersion ? "Update neod to go on with this list. " : ""}To start a new list, ${move}; no copy is deleted.`,
				);
			}
		}
		manifest = { key, data, dirty: false };
		return manifest;
	}

	/** Whether the file at `path` is a regular file holding exactly the text the manifest recorded (the hash); ENOENT counts as absent. */
	async function holds(
		path: string,
		hash: string,
	): Promise<"yes" | "no" | "absent"> {
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await io(lstat(path));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
			throw error;
		}
		if (!info.isFile() || info.size > MAX_PROVEN_BYTES) return "no";
		const bytes = await io(readFile(path));
		return createHash("sha256").update(bytes).digest("hex") === hash
			? "yes"
			: "no";
	}

	async function atomicWrite(
		root: string,
		dirs: string[],
		name: string,
		text: string,
	) {
		const tmp = joinInside(
			root,
			TMP_DIR,
			`bk-${randomBytes(10).toString("hex")}`,
		);
		// held with the page while a call on it is out, so that `keepParked` leaves it alone
		calls.also(basename(tmp));
		let handle: Awaited<ReturnType<typeof open>> | null = null;
		try {
			handle = await ioOpen(open(tmp, "wx", 0o600), tmp);
			await io(handle.writeFile(text, "utf8"));
			// on disk before it is renamed into place: after a crash the copy is whole or the old one
			await io(handle.sync());
			await io(handle.close());
			handle = null;
			const dir = await io(ensureDirChain(root, dirs));
			await io(rename(tmp, joinInside(dir, name)));
		} catch (error) {
			const left = handle;
			await tidyAfter(error, async (work) => {
				if (left) await quietly(left.close(), work);
				await removeTemporary(tmp, work);
			});
			throw error;
		}
	}

	/** The text of the backup file of a page. Throws when the content could not be read back (it is then not written). */
	function compose(node: NoteTreeNode, slate: unknown[] | null): string {
		const ancestors: { id: string; title: string }[] = [];
		const seen = new Set([node.id]);
		let cur = node.parentId;
		while (cur !== null && !seen.has(cur) && ancestors.length < 64) {
			const parent = deps.tree.get(cur);
			if (!parent) break;
			seen.add(cur);
			ancestors.unshift({ id: parent.id, title: parent.title });
			cur = parent.parentId;
		}
		const content = slate ?? [];
		try {
			checkContent(content);
		} catch (error) {
			throw new Unbackupable(messageOf(error));
		}
		// the lookups below are store reads: their errors are ordinary failures (retried), not a verdict on the page
		const files = attachmentIdsOf(content).flatMap((id) => {
			const found = deps.files.lookup(id);
			return found
				? [
						{
							id,
							name: found.name,
							storedName: found.storedName,
							...(found.mime ? { mime: found.mime } : {}),
						},
					]
				: [];
		});
		try {
			const text = serializeBackup({
				id: node.id,
				title: node.title,
				parentId: node.parentId,
				ancestors,
				tags: node.tags ?? [],
				createdAt: node.createdAt ?? null,
				updatedAt: node.updatedAt ?? null,
				trashedAt: node.trashedAt,
				content,
				files,
			});
			// above this size the writer could not tell its own file from a foreign one (holds), so it would move it aside every time
			if (Buffer.byteLength(text) > MAX_PROVEN_BYTES)
				throw new Error("The note is too large for the backup (over 64 MiB)");
			// what is written must be what the reader accepts, so that a file of ours is never refused by our own check
			checkReadable(text, files.length);
			return text;
		} catch (error) {
			throw new Unbackupable(messageOf(error));
		}
	}

	/**
	 * Moves the regular file `root/<dirs>/<name>` to `.orphaned/<stamp>/<dirs>/<name>`. Refuses (throws) when something else is
	 * already there or the path is not a plain file, so nothing is ever overwritten and a folder is never carried off.
	 */
	async function moveAside(
		root: string,
		dirs: string[],
		name: string,
		stamp: string,
	) {
		const dir = await existingDir(root, dirs);
		if (dir === null) return;
		const file = joinInside(dir, name);
		const info = await io(lstat(file)).catch((e: NodeJS.ErrnoException) => {
			if (e.code === "ENOENT") return null;
			throw e;
		});
		if (info === null) return;
		if (!info.isFile())
			throw new Error(
				"Something that is not a file is where this note belongs",
			);
		const aside = await io(ensureDirChain(root, [ORPHANED, stamp, ...dirs]));
		const target = joinInside(aside, name);
		if (await exists(target))
			throw new Error("A copy is already set aside at this path");
		await io(rename(file, target));
	}

	/** Whether a copy says it is from a later state of the page than this database has (see `baseline`). */
	const isLater = (updatedAt: number | null, node: NoteTreeNode): boolean =>
		updatedAt !== null &&
		node.updatedAt !== undefined &&
		updatedAt >
			Math.min(node.updatedAt, baseline.get(node.id) ?? node.updatedAt);

	/**
	 * Whether the file a write left behind (`bk-`) holds nothing that is not elsewhere: it was never finished, it is a list
	 * of files, or it is a copy of a page no later than the database has. Everything else whole may be the only one of its
	 * kind (a copy newer than a restored database, of a page it does not know, or of a newer neod).
	 */
	function isSpent(bytes: Buffer): boolean {
		const text = bytes.toString("utf8");
		try {
			JSON.parse(text);
		} catch {
			return true;
		}
		const parsed = parseBackup(bytes);
		if (parsed.ok) {
			const node = deps.tree.get(parsed.file.id);
			if (node === null) return deps.deleted?.has(parsed.file.id) === true;
			return !isLater(parsed.file.updatedAt, node);
		}
		try {
			parseManifest(text);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * What a run left in `.tmp/` (it ended, or a call did not answer). A page file that was being moved (`mv-`) is set aside
	 * in `.orphaned/`: kept and not left where nobody looks. A write that never got into place (`bk-`) is removed when it is
	 * spent (see `isSpent`), and set aside too when not. A file whose call does not answer stays held and waits; `carryOn`
	 * says whether the others are still looked at.
	 */
	async function keepParked(
		root: string,
		stamp: string,
		carryOn: () => Promise<void>,
	) {
		calls.workOn([]);
		const names = await io(readdir(joinInside(root, TMP_DIR)));
		for (const name of names) {
			if (!/^(mv|bk)-/.test(name) || calls.holds([name])) continue;
			calls.workOn([name]);
			const file = joinInside(root, TMP_DIR, name);
			try {
				if (name.startsWith("bk-")) {
					// what cannot be read here (too large, not a plain file) is set aside, not judged
					const bytes = await readBounded(file);
					if (bytes !== null && isSpent(bytes)) {
						await io(unlink(file));
						continue;
					}
				}
				const aside = await io(ensureDirChain(root, [ORPHANED, stamp]));
				await io(rename(file, joinInside(aside, name)));
			} catch (error) {
				// one file that cannot be dealt with must not stop the backup of every page
				if (error instanceof Unanswered) await carryOn();
				deps.onError?.("a file left in .tmp could not be cleared", error);
			}
		}
	}

	/**
	 * The Markdown copy an older build wrote for a page whose JSON backup now exists: set aside in `.orphaned/` (never deleted,
	 * whether or not it was changed), and only after the JSON just written has been read back from the share and matches.
	 */
	async function retireLegacy(
		root: string,
		entry: { path: string; hash: string },
		json: { dirs: string[]; name: string; hash: string },
		stamp: string,
		prunes: string[][],
	) {
		const segs = entry.path.split("/");
		const dirs = segs.slice(0, -1);
		const name = segs[segs.length - 1] as string;
		const dir = await existingDir(root, dirs);
		if (dir === null) return;
		if ((await holds(joinInside(dir, name), entry.hash)) === "absent") return;
		const jsonDir = await existingDir(root, json.dirs);
		if (
			jsonDir === null ||
			(await holds(joinInside(jsonDir, json.name), json.hash)) !== "yes"
		)
			throw new Error(
				"The backup file could not be read back, the old copy stays where it is",
			);
		await moveAside(root, dirs, name, stamp);
		prunes.push(dirs);
	}

	/** The bytes of a regular file of at most `MAX_PROVEN_BYTES`, else null; the size is checked again on the open handle. */
	async function readBounded(path: string): Promise<Buffer | null> {
		const info = await io(lstat(path));
		if (!info.isFile() || info.size > MAX_PROVEN_BYTES) return null;
		const handle = await ioOpen(open(path, "r"));
		let failure: unknown;
		try {
			const opened = await io(handle.stat());
			if (!opened.isFile() || opened.size > MAX_PROVEN_BYTES) return null;
			return await io(handle.readFile());
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			await tidyAfter(failure, (work) => quietly(handle.close(), work));
		}
	}

	/**
	 * Whether the file at `file` (the one the manifest vouches for) may be from a later state of the page than this database
	 * has: its `updatedAt` is later than the page's, or than the page's when this process first saw it (`baseline`; an edit
	 * after a restore moves the page's own `updatedAt` forward). A file that cannot be read as a backup of this page counts as
	 * later: it is kept, not replaced. A page without `updatedAt` is not compared.
	 */
	async function mayBeLater(
		file: string,
		node: NoteTreeNode,
	): Promise<boolean> {
		if (node.updatedAt === undefined) return false;
		const bytes = await readBounded(file);
		if (bytes === null) return true;
		const parsed = parseBackup(bytes);
		if (!parsed.ok || parsed.file.id !== node.id) return true;
		return isLater(parsed.file.updatedAt, node);
	}

	// -- one export run --

	async function runBatch(ids: string[]): Promise<Map<string, string>> {
		const errors = new Map<string, string>();
		const resolved = await deps.root();
		if (
			(resolved.kind !== "nas" && resolved.kind !== "local") ||
			!resolved.root
		)
			throw new Error(resolved.warning ?? "The notes storage is not available");
		const root = resolved.root;
		// the words for where the notes are: a share only when they are on one
		const place =
			resolved.kind === "nas"
				? `the NAS share ${resolved.share ?? ""}`.trim()
				: "the disk with the notes";
		const silent =
			resolved.kind === "nas"
				? "The NAS share is not answering"
				: "The disk with the notes is not answering";
		// calls out on another storage, chosen before, neither hold anything here nor lose their name in a message
		calls.on(`${resolved.kind}:${resolved.share ?? ""}:${root}`, place);
		/** What the owner can do about calls that stay out. */
		const help = () => advice(calls.where() ?? place);
		const stillOut = () =>
			`${calls.count()} file calls on ${calls.where() ?? place} have not come back; neod waits for them. ${help()}`;
		const waitingForList = () =>
			new Error(
				`Still waiting for the list of backed-up pages on ${calls.where() ?? place}. ${help()}`,
			);
		if (calls.count() >= MAX_UNANSWERED) throw new Error(stillOut());
		if (calls.count() > 0 && !(await answers(root))) throw new Error(silent);
		/** After a call that did not answer: the run goes on only if few calls are out and the storage still answers. */
		const carryOn = async () => {
			if (calls.count() >= MAX_UNANSWERED) throw new Error(stillOut());
			if (!(await answers(root))) throw new Error(silent);
		};
		await ensureDirs(resolved);
		const stamp = new Date(deps.clock()).toISOString().replace(/[:.]/g, "-");
		await keepParked(root, stamp, carryOn);
		const kept = manifest;
		const loaded = await loadManifest(root, resolved, waitingForList);
		const data = loaded.data;
		/** False while a list read just now is not yet known to be this storage's. */
		let checked = loaded === kept;
		/**
		 * Ends the run when the storage is no longer the one it began on (another share was chosen, or the mount went away).
		 * Every share is bound onto the same path: its list must never reach another one, and "not found" then says nothing
		 * about the files of this one. Everything is looked at again.
		 */
		const stillHere = async () => {
			const now = await deps.root().catch(() => null);
			if (isSameStorage(resolved, now)) return;
			// A list read just now may be another storage's, or "none yet" only because the mount went away. One that passed
			// this check before is this storage's, line by line: it keeps what is not saved yet.
			if (!checked) manifest = null;
			reconcile = true;
			// a storage that is only away says so itself
			throw new StorageChanged(
				(now?.kind === "down" && now.warning) ||
					"The notes storage changed during the backup; neod runs it again",
			);
		};
		await stillHere();
		checked = true;
		/** Takes a page out of the list. */
		const drop = async (id: string) => {
			await stillHere();
			delete data.notes[id];
			loaded.dirty = true;
		};
		/** Notes in the list where a page's file now is. */
		const record = async (
			id: string,
			entry: Manifest["notes"][string],
		): Promise<void> => {
			await stillHere();
			data.notes[id] = entry;
			unsure.delete(id);
			loaded.dirty = true;
		};
		if (reconcile) {
			reconcile = false;
			// After a start: copies of notes the tree no longer has are retired too. A copy of an id the database recorded as
			// deleted for good is deleted; any other (the database was restored or reinstalled, the share is older than it)
			// is moved aside, never deleted. Only when the tree has notes at all: a tree that looks empty retires nothing.
			if (deps.tree.nodes().length > 0) {
				let room = MAX_RETIRED_PER_START;
				for (const id of Object.keys(data.notes))
					if (room > 0 && !ids.includes(id) && deps.tree.get(id) === null) {
						ids.push(id);
						room--;
					}
			}
		}
		const paths = exportPaths(deps.tree.nodes());
		const prunes: string[][] = [];

		/** What the work on a page touches: the page, where its file is and where it belongs. */
		const keysOf = (id: string): string[] => {
			// by path too: a late rename or unlink must not hit the file of another page that took the name
			const keys = [id];
			for (const path of [
				data.notes[id]?.path,
				paths.get(id)?.join("/"),
				unsure.get(id)?.path,
			])
				if (path !== undefined) keys.push(path.toLowerCase());
			return keys;
		};
		/** The message with the page's title in front, as skipped pages have it; a page that is gone by its file's name. */
		const named = (id: string, message: string): string => {
			const title =
				deps.tree.get(id)?.title ??
				data.notes[id]?.path
					.split("/")
					.at(-1)
					?.replace(/\.(json|md)$/, "");
			return title === undefined ? message : `"${title}": ${message}`;
		};
		/** Starts the work on a page. False: an earlier call for it, or for one of its files, has not come back. */
		const begin = (id: string): boolean => {
			// A moved page may not have been scheduled (its folder was renamed): kept pending if this run ends before it is done.
			if (!ids.includes(id)) ids.push(id);
			const keys = keysOf(id);
			calls.workOn(keys);
			if (calls.holds(keys)) {
				errors.set(
					id,
					named(
						id,
						`Still waiting for an earlier call for this page. ${help()}`,
					),
				);
				return false;
			}
			late.delete(id);
			return true;
		};
		/** A page failed. When a call did not answer, the run goes on only if the storage does and few calls are out. */
		const failed = async (id: string, error: unknown) => {
			if (error instanceof StorageChanged) throw error;
			const silentCall = error instanceof Unanswered;
			errors.set(
				id,
				silentCall ? named(id, messageOf(error)) : messageOf(error),
			);
			if (!silentCall) return;
			late.add(id);
			await carryOn();
		};

		/** One pass over the pages `member` picks: first those that are gone, then the moved ones, then the writes. */
		async function pass(member: (id: string) => boolean) {
			const toWrite = new Set<string>();

			// what an earlier run was putting in place when it failed: where it did arrive, the list takes it, so it counts as ours
			for (const [id, { storage, path, hash }] of unsure) {
				if (storage !== loaded.key || !member(id) || !begin(id)) continue;
				try {
					const segs = path.split("/");
					const dirs = segs.slice(0, -1);
					const name = segs[segs.length - 1] as string;
					const dir = await existingDir(root, dirs);
					if (
						dir === null ||
						(await holds(joinInside(dir, name), hash)) !== "yes"
					) {
						// "not found" says nothing when the mount has just gone away
						await stillHere();
						unsure.delete(id);
						continue;
					}
					const old = data.notes[id];
					if (old && isLegacy(old.path))
						await retireLegacy(root, old, { dirs, name, hash }, stamp, prunes);
					await record(id, { path, hash });
				} catch (error) {
					await failed(id, error);
				}
			}

			// notes that are gone: remove the file the manifest names (and only that)
			for (const id of ids.filter(member)) {
				const node = deps.tree.get(id);
				if (node !== null) {
					if (node.kind === "page") toWrite.add(id);
					continue;
				}
				skipped.delete(id);
				const entry = data.notes[id];
				if (entry && begin(id)) {
					try {
						const segs = entry.path.split("/");
						const dirs = segs.slice(0, -1);
						const dir = await existingDir(root, dirs);
						if (dir !== null) {
							const file = joinInside(dir, segs[segs.length - 1] as string);
							// Only a file that still holds what we wrote is touched; one that was changed (or is not a plain file) is left alone.
							if ((await holds(file, entry.hash)) === "yes") {
								if (deps.deleted?.has(id)) {
									await io(unlink(file)).catch((e) => {
										if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
									});
								} else {
									// The database does not say this note was deleted: it may only be unknown to it. Keep the copy.
									await moveAside(
										root,
										dirs,
										segs[segs.length - 1] as string,
										stamp,
									);
								}
								prunes.push(dirs);
							}
						}
						await drop(id);
					} catch (error) {
						if (error instanceof Error && /path segment/.test(error.message))
							await drop(id); // a manifest line that does not describe a file of ours
						else await failed(id, error);
					}
				}
			}

			// notes that moved: park every moved file first, then place them, so that swapped names do not clash
			const staged: {
				id: string;
				from: string;
				to: string[];
				tmp: string;
				/** The file name of `tmp`: held with the page while it is moved, so that `keepParked` leaves it alone. */
				parked: string;
			}[] = [];
			for (const [id, entry] of Object.entries(data.notes)) {
				const to = paths.get(id);
				// a copy of an older build (`.md`) is not moved: the JSON is written at its place and the old file retired
				if (!to || to.join("/") === entry.path || isLegacy(entry.path))
					continue;
				if (!member(id) || !begin(id)) continue;
				try {
					const segs = entry.path.split("/");
					const dir = await existingDir(root, segs.slice(0, -1));
					if (dir === null)
						throw Object.assign(new Error("gone"), { code: "ENOENT" });
					const name = segs[segs.length - 1] as string;
					const file = joinInside(dir, name);
					// the name stays in it: a file that is left here can still be told by it
					const parked = `mv-${randomBytes(8).toString("hex")}-${name}`;
					const tmp = joinInside(root, TMP_DIR, parked);
					const proof = await holds(file, entry.hash);
					if (proof === "absent")
						throw Object.assign(new Error("gone"), { code: "ENOENT" });
					if (proof === "no") {
						// Somebody changed it (or swapped it): it is no longer ours to move. The note is written at its new place.
						await drop(id);
						toWrite.add(id);
						continue;
					}
					calls.also(parked);
					await io(rename(file, tmp));
					staged.push({ id, from: entry.path, to, tmp, parked });
				} catch (error) {
					if (
						(error as NodeJS.ErrnoException).code === "ENOENT" ||
						/path segment/.test(messageOf(error))
					) {
						await drop(id); // the old file is gone: write the note afresh
						toWrite.add(id);
					} else await failed(id, error);
				}
			}
			for (const move of staged) {
				calls.workOn([...keysOf(move.id), move.parked]);
				try {
					const dirs = move.to.slice(0, -1);
					const dir = await io(ensureDirChain(root, dirs));
					const target = joinInside(dir, move.to[move.to.length - 1] as string);
					if (await exists(target))
						throw new Error("Another file is already where this note belongs");
					const { hash } = data.notes[move.id] as { hash: string };
					const to = move.to.join("/");
					unsure.set(move.id, { storage: loaded.key, path: to, hash });
					await io(rename(move.tmp, target));
					await record(move.id, { path: to, hash });
					prunes.push(move.from.split("/").slice(0, -1));
					toWrite.add(move.id);
				} catch (error) {
					if (error instanceof StorageChanged) throw error;
					let why = error;
					// Put the file back where it was, if nothing is there by now and nothing is still on its way there (another
					// move of this run that did not answer). Otherwise, and behind a call of its own that did not answer, it stays
					// in `.tmp/` and the next run sets it aside (`keepParked`): it is never deleted here.
					if (
						!(error instanceof Unanswered) &&
						!calls.holds([move.from.toLowerCase()])
					)
						try {
							const segs = move.from.split("/");
							const dir = await io(ensureDirChain(root, segs.slice(0, -1)));
							const back = joinInside(dir, segs[segs.length - 1] as string);
							if (!(await exists(back))) await io(rename(move.tmp, back));
						} catch (again) {
							if (again instanceof Unanswered) why = again;
						}
					await failed(move.id, why);
				}
			}

			// notes to write
			for (const id of toWrite) {
				const node = deps.tree.get(id);
				const path = paths.get(id);
				if (!node || !path || errors.has(id) || !begin(id)) continue;
				try {
					const slate = await deps.content.slateJson(id);
					const dirs = path.slice(0, -1);
					let text: string;
					try {
						text = compose(node, slate);
					} catch (error) {
						// store errors in the lookups are ordinary failures (the outer catch keeps the page pending)
						if (!(error instanceof Unbackupable)) throw error;
						// this page's content cannot be a backup: not a failure of the share, so no retry and no backoff for the others
						if (!skipped.has(id))
							deps.onError?.("a note cannot be backed up", error);
						skipped.set(id, `"${node.title}": ${messageOf(error)}`);
						continue;
					}
					skipped.delete(id);
					const hash = createHash("sha256").update(text).digest("hex");
					const pathText = path.join("/");
					const entry = data.notes[id];
					if (entry && entry.path === pathText && entry.hash === hash) {
						const dir = await existingDir(root, dirs);
						const there =
							dir !== null &&
							(await io(
								lstat(joinInside(dir, path[path.length - 1] as string)),
							).then(
								(i) => i.isFile(),
								(e: NodeJS.ErrnoException) => {
									if (e.code === "ENOENT") return false;
									throw e;
								},
							));
						if (there) {
							baseline.delete(id);
							continue;
						}
					}
					const name = path[path.length - 1] as string;
					const dir = await existingDir(root, dirs);
					const present = dir !== null && (await exists(joinInside(dir, name)));
					let skipWrite = false;
					if (present) {
						const file = joinInside(dir as string, name);
						let mine =
							entry !== undefined &&
							entry.path === pathText &&
							(await holds(file, entry.hash)) === "yes";
						// The manifest vouches for the file, but a database restored from an older copy has the older state of the
						// page: a file from a later state is kept in .orphaned/, not replaced.
						if (mine && (await mayBeLater(file, node))) mine = false;
						if (!mine) {
							// Not a file this writer put there (or changed since): never overwritten. When it is exactly what would be
							// written, nothing to do; otherwise it is set aside (a newer or foreign copy stays recoverable).
							if ((await holds(file, hash)) === "yes") skipWrite = true;
							else await moveAside(root, dirs, name, stamp);
						}
					}
					unsure.set(id, { storage: loaded.key, path: pathText, hash });
					if (!skipWrite) await atomicWrite(root, dirs, name, text);
					// The copy of an older build goes only once the JSON exists; if that fails the manifest keeps naming it and the next run retries.
					if (entry && isLegacy(entry.path))
						await retireLegacy(
							root,
							entry,
							{ dirs, name, hash },
							stamp,
							prunes,
						);
					await record(id, { path: pathText, hash });
					baseline.delete(id);
				} catch (error) {
					await failed(id, error);
				}
			}
		}

		// pages that did not answer last time go after all others
		const last = new Set(late);
		await pass((id) => !last.has(id));
		if (last.size > 0) await pass((id) => last.has(id));

		if (loaded.dirty) {
			calls.workOn([MANIFEST]);
			// an earlier write of the list that is still out could land on top of this one
			if (calls.holds([MANIFEST])) throw waitingForList();
			await stillHere();
			await atomicWrite(root, [], MANIFEST, `${JSON.stringify(data)}\n`);
			loaded.dirty = false;
		}
		calls.workOn([]);
		for (const dirs of prunes) await prune(root, dirs);
		return errors;
	}

	// -- scheduling --

	async function flushOnce(): Promise<boolean> {
		if (pending.size === 0) return true;
		const ids = [...pending];
		inflight = new Set(ids);
		for (const id of ids) pending.delete(id);
		firstAt = null;
		let errors: Map<string, string>;
		try {
			errors = await runBatch(ids);
			down = false;
		} catch (error) {
			// a call of the run itself (the list, `.tmp/`) says where it was made and what helps, as a page's message does
			const why =
				error instanceof Unanswered
					? `A file on ${error.work.place} did not answer in time. ${advice(error.work.place)}`
					: messageOf(error);
			errors = new Map(ids.map((id) => [id, why]));
			deps.onError?.("the notes backup could not run", error);
			down = true;
		}
		inflight = new Set();
		failing = new Set(errors.keys());
		for (const id of errors.keys()) pending.add(id);
		// a page that cannot be a backup at all counts too: the status line calls that failing
		if (errors.size === 0 && skipped.size === 0) failingSince = null;
		else failingSince ??= deps.clock();
		if (errors.size === 0) {
			lastOk = deps.clock();
			lastError = null;
			failures = 0;
			notBefore = 0;
			return true;
		}
		lastError = [...errors.values()][0] ?? "unknown error";
		failures++;
		const wait = Math.min(baseBackoff * 2 ** (failures - 1), maxBackoff);
		notBefore = deps.clock() + wait;
		armForPending();
		return false;
	}

	/**
	 * Arms the timer for what is pending. After a failure nothing runs before the backoff is over, so that typing during an
	 * outage does not ask a hung share every 5 s. When the run itself worked and only some pages failed, a page that did not
	 * fail is not held up by them.
	 */
	function armForPending() {
		const now = deps.clock();
		const soon = Math.min(
			debounceMs,
			Math.max(0, (firstAt ?? now) + maxWaitMs - now),
		);
		const fresh = !down && [...pending].some((id) => !failing.has(id));
		arm(fresh ? soon : Math.max(soon, notBefore - now));
	}

	function enqueue(): Promise<boolean> {
		const run = tail.then(flushOnce);
		tail = run.catch(() => {});
		return run;
	}

	return {
		schedule(noteId) {
			pending.add(noteId);
			if (firstAt === null) firstAt = deps.clock();
			armForPending();
		},
		scheduleAll() {
			reconcile = true;
			// every note, folders too: a tree with folders only still gets its run
			for (const node of deps.tree.nodes()) {
				if (node.updatedAt !== undefined && !baseline.has(node.id))
					baseline.set(node.id, node.updatedAt);
				this.schedule(node.id);
			}
		},
		async flushAll() {
			if (pending.size === 0) {
				await tail;
				return;
			}
			disarm();
			for (let i = 0; i < 50 && pending.size > 0; i++) {
				if (!(await enqueue())) break;
			}
		},
		async whenIdle() {
			let seen: Promise<unknown>;
			do {
				seen = tail;
				await seen;
			} while (seen !== tail);
		},
		failingSince: () => failingSince,
		status() {
			const first = skipped.values().next().value;
			return {
				lastOk,
				lastError:
					lastError ??
					(first === undefined
						? null
						: `${first}${skipped.size > 1 ? ` (and ${skipped.size - 1} more)` : ""}`),
				pending: pending.size + inflight.size,
			};
		},
		stop() {
			stopped = true;
			disarm();
		},
	};
}

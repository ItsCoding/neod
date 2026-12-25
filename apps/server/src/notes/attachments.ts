import { createHash, randomBytes, randomInt } from "node:crypto";
import { constants } from "node:fs";
import {
	copyFile,
	type FileHandle,
	link,
	lstat,
	open,
	readdir,
	rename,
	unlink,
} from "node:fs/promises";
import { extname } from "node:path";
import type { Readable } from "node:stream";
import { NOTES_FILE_LIMITS, type NoteFileInfo, noteFileUrl } from "@neo/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { note, noteFile, setting } from "../db/schema.js";
import { DeadlineError, within, withinOrLate } from "../storage/browse.js";
import {
	cleanFileName,
	downloadName,
	extForMime,
	isInlineMime,
	SNIFF_BYTES,
	type Sniffed,
	sniffFile,
} from "./sniff.js";
import {
	ensureDirChain,
	ensureDirs,
	FILES_DIR,
	isSameStorage,
	joinInside,
	type NotesRoot,
	ORPHANED,
	freeBytes as realFreeBytes,
	rootAnswers,
	TMP_DIR,
} from "./storage.js";

// Attachments of notes (docs/superpowers/specs/notes-N2-as-built.md): the upload is streamed into `<root>/.tmp/`, judged
// by its first bytes, and only then renamed to `<root>/files/<random>.<ext>`. Nothing the client sends becomes part of a
// path. The storage root comes from `resolveNotesRoot`: a share that is configured but down refuses the upload, it never
// lands on a local disk.

export class AttachmentFailure extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "AttachmentFailure";
	}
}

export interface AttachmentsDeps {
	db: Db;
	clock: () => number;
	/** The current storage root (`resolveNotesRoot` bound to its deps). */
	root: () => Promise<NotesRoot>;
	newId?: () => string;
	limits?: Partial<{
		maxFileBytes: number;
		maxFilesPerMinute: number;
		maxConcurrent: number;
		reserveBytes: number;
		/** Calls on the storage that may be outstanding at once (a hung share keeps its slots until the calls come back). */
		maxShareIo: number;
	}>;
	freeBytes?: (path: string) => Promise<number | null>;
	/** An upload that sends nothing for this long is dropped. */
	idleMs?: number;
	/** Bound of one file system call. */
	fileDeadlineMs?: number;
}

export interface StoreInput {
	noteId: string;
	/** The name the client gave (already decoded); it is cleaned here and used for display only. */
	name: string;
	/** The declared size (`Content-Length`). */
	size: number;
	stream: Readable;
	signal?: AbortSignal;
}

export interface OpenedFile {
	name: string;
	downloadName: string;
	mime: string;
	size: number;
	inline: boolean;
	stream: Readable;
}

export interface FileCopies {
	/** The id of the copy, by the place of the file in what was asked for; none for one that is not there any more. */
	ids: (string | undefined)[];
	/** The name of each file that neod knows, by the same place. */
	names: (string | undefined)[];
	insert(at: number, noteId: string): void;
	discard(): Promise<void>;
	/**
	 * Ends the copying, after `insert` or `discard`: until then it counts as a running upload, so that the daily look for
	 * files without a row leaves the copies alone.
	 */
	release(): void;
}

export interface Attachments {
	store(input: StoreInput): Promise<NoteFileInfo>;
	open(fileId: string): Promise<OpenedFile>;
	lookup(
		fileId: string,
	): { name: string; storedName: string; mime: string } | null;
	/**
	 * A second copy of each of these files, for another note to own: what is done with the first note's files (also by an
	 * older neod) then does not reach them. The bytes are there when this returns, the rows are not: `insert` writes one
	 * inside the caller's transaction, `discard` removes the bytes again when nothing came of it. A name that is no file
	 * is left out.
	 */
	prepareCopies(fileIds: string[]): Promise<FileCopies>;
	/** Deletes the files and rows of a note (call before deleting the note forever); returns how many. */
	purgeNote(noteId: string): Promise<number>;
	/** Bytes of the attachments of notes that exist. */
	filesBytes(): number;
	/** Rows of attachments in all, including those of notes that are gone (until the sweep removes them). */
	rowCount(): number;
	/** Uploads running now: into one note, or (no argument) in all. A delete or a change of the storage waits for them. */
	activeUploads(noteId?: string): number;
	/**
	 * Deletes what belongs to notes that are gone (their rows and files). At most once a day it also looks for files no row
	 * names: those in `files/` older than `SWEEP_GRACE_MS` are set aside in `.orphaned/`, never deleted (a database that was
	 * reinstalled or restored does not know files that are still wanted), and old temporary uploads are deleted. With nothing
	 * to do it does not touch the storage. Throws when the storage is not usable; rows then stay for the next run.
	 * `files` counts both the deleted and the set aside.
	 */
	sweep(): Promise<{ rows: number; files: number }>;
}

const NOTE_ID = /^[a-z0-9]{12}$/;
const FILE_ID = /^[a-z0-9]{12}$/;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const newFileId = (): string =>
	Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(
		"",
	);

const RATE_WINDOW_MS = 60_000;
/** A file that no row names is left alone this long: it may be between its rename and its row. */
export const SWEEP_GRACE_MS = 10 * 60_000;
/** A leftover temporary upload is removed after this long. */
const TMP_GRACE_MS = 60 * 60_000;
/** Files that no row names are looked for at most this often. */
export const LEFTOVER_LOOK_MS = 24 * 3_600_000;
const LEFTOVER_LOOK_KEY = "notes.leftover-look";
const SWEEP_MAX_ENTRIES = 2000;
/** The names the server gives stored files: 32 hex characters and the sniffed extension. Nothing else is ever deleted by the sweep. */
const STORED_NAME = /^[0-9a-f]{32}\.[a-z0-9]{1,8}$/;
// upload temp files and the probe files that read the share's clock
const TMP_NAME = /^(?:up-[0-9a-f]{24}|clock-[0-9a-f]{12})$/;

function mapFsError(error: unknown): never {
	if (error instanceof AttachmentFailure) throw error;
	if (error instanceof DeadlineError)
		throw new AttachmentFailure(503, "The storage is not answering");
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOSPC" || code === "EDQUOT")
		throw new AttachmentFailure(507, "The storage is full");
	if (code === "EACCES" || code === "EPERM" || code === "EROFS")
		throw new AttachmentFailure(
			503,
			"The storage does not let neod write there (check the NAS export, see the runbook)",
		);
	if (typeof code === "string" && /^E[A-Z]+$/.test(code))
		throw new AttachmentFailure(503, "The storage did not accept the file");
	throw error;
}

export function createAttachments(deps: AttachmentsDeps): Attachments {
	const maxFileBytes =
		deps.limits?.maxFileBytes ?? NOTES_FILE_LIMITS.maxFileBytes;
	const maxPerMinute =
		deps.limits?.maxFilesPerMinute ?? NOTES_FILE_LIMITS.maxFilesPerMinute;
	const reserve = deps.limits?.reserveBytes ?? NOTES_FILE_LIMITS.reserveBytes;
	const idleMs = deps.idleMs ?? 30_000;
	const fileMs = deps.fileDeadlineMs ?? 8000;
	const newId = deps.newId ?? newFileId;
	const freeOf = deps.freeBytes ?? realFreeBytes;
	const recent: number[] = [];
	const maxConcurrent = deps.limits?.maxConcurrent ?? 4;
	let active = 0;
	const activeByNote = new Map<string, number>();

	// Calls on the storage go through a few slots. A slot comes back when the call itself has come back, not when its deadline
	// has passed: on a hung share the stuck calls keep their slots, so at most `maxShareIo` threads are stuck in calls that take
	// a slot, however many images a note shows. A call that finds no free slot waits for one up to the deadline (a healthy share
	// frees them in milliseconds), and at most MAX_WAITING wait at once. The closes of handles that are given up take no slot
	// (a refused slot must never leave a handle unclosed, and an unclosed handle ends the process when it is collected), so each
	// running upload (at most `maxConcurrent`) can have one stuck close on top. That is bounded too: a new upload is refused
	// while the check of the storage root is stuck.
	const maxShareIo = deps.limits?.maxShareIo ?? 4;
	const MAX_WAITING = 64;
	let inUse = 0;
	const waiting: Array<() => void> = [];
	const busy = () =>
		new AttachmentFailure(503, "The storage is busy; try again in a moment");
	const acquire = async (): Promise<void> => {
		if (inUse < maxShareIo) {
			inUse++;
			return;
		}
		if (waiting.length >= MAX_WAITING) throw busy();
		await new Promise<void>((resolve, reject) => {
			const entry = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				const at = waiting.indexOf(entry);
				if (at >= 0) waiting.splice(at, 1);
				reject(busy());
			}, fileMs);
			waiting.push(entry);
		});
	};
	const release = () => {
		const next = waiting.shift();
		if (next) next();
		else inUse--;
	};
	/**
	 * `late` is for a call whose result must be closed: when the answer comes after the deadline, nobody owns it any more and
	 * `late` gets it. The slot then stays taken until `late` has finished too. A close on a share that has just been answering
	 * late is the call most likely to hang as well, and its thread must count against `maxShareIo` like the open's did.
	 */
	const io = async <T>(
		call: () => Promise<T>,
		late?: (value: T) => Promise<unknown>,
	): Promise<T> => {
		await acquire();
		let promise: Promise<T>;
		try {
			promise = call();
		} catch (error) {
			release();
			throw error;
		}
		if (!late) {
			promise.then(release, release);
			return within(promise, fileMs);
		}
		const lateRun: { current: Promise<unknown> | null } = { current: null };
		const result = withinOrLate(promise, fileMs, (value) => {
			lateRun.current = late(value);
			return lateRun.current;
		});
		// registered after the one inside `withinOrLate`, so it runs after it: `lateRun` is set by then if the call was late
		promise.then(
			() => {
				if (lateRun.current) lateRun.current.then(release, release);
				else release();
			},
			() => release(),
		);
		return result;
	};
	/** `open` through a slot. `made`: the path the call creates (`wx`), removed again if the handle comes too late. */
	const ioOpen = (
		call: () => Promise<FileHandle>,
		made?: string,
	): Promise<FileHandle> =>
		io(call, async (handle) => {
			await handle.close().catch(() => {});
			if (made) await unlink(made).catch(() => {});
		});
	/**
	 * Closes a handle that is no longer needed. Not through a slot: a refused slot must never leave a handle unclosed, because
	 * an unclosed handle is closed by the garbage collector and that ends the process (the read streams close theirs outside
	 * the slots as well). Bounded by the deadline.
	 */
	const closeHandle = (handle: FileHandle): Promise<void> =>
		within(handle.close(), fileMs);
	const closeQuietly = (handle: FileHandle): Promise<void> =>
		closeHandle(handle).then(
			() => {},
			() => {},
		);

	const usableRoot = async (): Promise<NotesRoot & { root: string }> => {
		const r = await deps.root();
		if ((r.kind !== "nas" && r.kind !== "local") || r.root === undefined)
			throw new AttachmentFailure(
				503,
				r.warning ?? "The notes storage is not available",
			);
		try {
			await rootAnswers(r);
		} catch {
			throw new AttachmentFailure(503, "The NAS share is not answering");
		}
		return r as NotesRoot & { root: string };
	};

	/** The time on the share: the modification time of a file made there now (it is removed again). */
	const shareClock = async (root: string): Promise<number> => {
		const path = joinInside(
			root,
			TMP_DIR,
			`clock-${randomBytes(6).toString("hex")}`,
		);
		try {
			const probe = await ioOpen(() => open(path, "wx", 0o600), path);
			await closeHandle(probe);
			const info = await io(() => lstat(path));
			return info.mtimeMs;
		} catch (error) {
			return mapFsError(error);
		} finally {
			// through a slot and under the deadline like every other call on the share
			await io(() => unlink(path)).catch(() => {});
		}
	};

	/** Kept in the database, so that a restart of neod does not look again. */
	const leftoverLookDue = (at: number): boolean => {
		const last = deps.db
			.select()
			.from(setting)
			.where(eq(setting.key, LEFTOVER_LOOK_KEY))
			.get()?.value;
		// either way round: a clock that was set back must not stop the looks for good
		return !(
			typeof last === "number" && Math.abs(at - last) < LEFTOVER_LOOK_MS
		);
	};
	const noteLeftoverLook = (at: number) => {
		deps.db
			.insert(setting)
			.values({ key: LEFTOVER_LOOK_KEY, value: at, updatedAt: at })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: at, updatedAt: at },
			})
			.run();
	};

	/**
	 * Deletes the file of a row. False when it is not there; "not there" lets the row go only when the storage is still the
	 * one that was asked (a mount that goes away leaves an empty folder).
	 */
	const removeStored = async (
		storage: NotesRoot & { root: string },
		storedName: string,
	): Promise<boolean> => {
		try {
			await io(() => unlink(joinInside(storage.root, FILES_DIR, storedName)));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") mapFsError(error);
			const now = await deps.root().catch(() => null);
			if (!isSameStorage(storage, now))
				throw new AttachmentFailure(
					409,
					// a storage that is only away says so itself
					(now?.kind === "down" && now.warning) ||
						"The notes storage changed; try again",
				);
			return false;
		}
	};

	/** Moves `files/<name>` to `.orphaned/<stamp>/files/<name>`. False, and nothing moved, when something is there already. */
	const setAside = async (
		root: string,
		stamp: string,
		name: string,
	): Promise<boolean> => {
		const dir = await io(() =>
			ensureDirChain(root, [ORPHANED, stamp, FILES_DIR]),
		);
		const target = joinInside(dir, name);
		const free = await io(() => lstat(target)).then(
			() => false,
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return true;
				throw error;
			},
		);
		if (!free) return false;
		await io(() => rename(joinInside(root, FILES_DIR, name), target));
		return true;
	};

	const rateLimit = () => {
		const now = deps.clock();
		while (recent.length > 0 && now - (recent[0] as number) >= RATE_WINDOW_MS)
			recent.shift();
		if (recent.length >= maxPerMinute)
			throw new AttachmentFailure(
				429,
				"Too many files at once; wait a moment and try again",
			);
		recent.push(now);
	};

	async function storeOne(input: StoreInput): Promise<NoteFileInfo> {
		if (!NOTE_ID.test(input.noteId))
			throw new AttachmentFailure(400, "That is not a note");
		if (!Number.isSafeInteger(input.size) || input.size <= 0)
			throw new AttachmentFailure(400, "The file is empty");
		if (input.size > maxFileBytes)
			throw new AttachmentFailure(
				413,
				`That file is larger than ${Math.floor(maxFileBytes / 1024 / 1024)} MiB`,
			);
		rateLimit();
		const resolved = await usableRoot();
		const root = resolved.root;
		try {
			await ensureDirs(resolved);
		} catch (error) {
			if (error instanceof AttachmentFailure) throw error;
			throw new AttachmentFailure(503, "The notes storage is not available");
		}
		const free = await freeOf(root);
		if (free !== null && free < input.size + reserve)
			throw new AttachmentFailure(507, "There is not enough free space");

		const display = cleanFileName(input.name);
		const tmpPath = joinInside(
			root,
			TMP_DIR,
			`up-${randomBytes(12).toString("hex")}`,
		);
		let handle: Awaited<ReturnType<typeof open>> | null = null;
		let renamedTo: string | null = null;
		let idleHit = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Destroying the stream with an error must never become an uncaught 'error' event (the reader may be busy writing).
		input.stream.on("error", () => {});
		const stop = (why: string) => input.stream.destroy(new Error(why));
		const onAbort = () => stop("aborted");
		input.signal?.addEventListener("abort", onAbort, { once: true });
		const arm = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				idleHit = true;
				stop("idle");
			}, idleMs);
		};
		try {
			if (input.signal?.aborted) onAbort();
			handle = await ioOpen(() => open(tmpPath, "wx", 0o600), tmpPath);
			const file: FileHandle = handle;
			const hash = createHash("sha256");
			const head: Buffer[] = [];
			let headLen = 0;
			let total = 0;
			let sniffed: Sniffed | null = null;
			const judge = (truncated: boolean) => {
				sniffed = sniffFile(Buffer.concat(head), truncated);
				if (!sniffed)
					throw new AttachmentFailure(415, "This kind of file is not allowed");
			};
			arm();
			try {
				for await (const raw of input.stream) {
					arm();
					const chunk = raw as Buffer;
					total += chunk.length;
					if (total > input.size)
						throw new AttachmentFailure(
							400,
							"The file is larger than it said it would be",
						);
					if (total > maxFileBytes)
						throw new AttachmentFailure(413, "That file is too large");
					if (sniffed === null) {
						head.push(chunk);
						headLen += chunk.length;
						if (headLen >= SNIFF_BYTES) judge(true);
					}
					hash.update(chunk);
					await io(() => file.write(chunk));
				}
			} catch (error) {
				if (idleHit)
					throw new AttachmentFailure(408, "The upload stopped sending data");
				if (input.signal?.aborted)
					throw new AttachmentFailure(499, "The upload was cancelled");
				throw error;
			} finally {
				clearTimeout(timer);
			}
			if (total !== input.size)
				throw new AttachmentFailure(
					400,
					"The file is shorter than it said it would be",
				);
			if (sniffed === null) judge(false);
			const kind = sniffed as unknown as Sniffed;
			// given up whatever the answer: a close that hit its deadline is still running, and closing again would wait again
			handle = null;
			await closeHandle(file);
			const storedName = `${randomBytes(16).toString("hex")}.${kind.storedExt}`;
			const finalPath = joinInside(root, FILES_DIR, storedName);
			await io(() => rename(tmpPath, finalPath));
			renamedTo = finalPath;
			// The upload may have taken minutes. Before the row exists, the storage must still be the one written to, and the note
			// must still be a live page; with no foreign key, a row for a note that is gone would never be cleaned up.
			if (!isSameStorage(resolved, await deps.root().catch(() => null)))
				throw new AttachmentFailure(
					409,
					"The notes storage changed during the upload; try again",
				);
			const id = newId();
			const sha256 = hash.digest("hex");
			deps.db.transaction((tx) => {
				const owner = tx
					.select({ kind: note.kind, trashedAt: note.trashedAt })
					.from(note)
					.where(eq(note.id, input.noteId))
					.get();
				if (owner?.kind !== "page" || owner.trashedAt !== null)
					throw new AttachmentFailure(
						409,
						"The note was deleted or moved to the trash during the upload",
					);
				tx.insert(noteFile)
					.values({
						id,
						noteId: input.noteId,
						name: display,
						mime: kind.mime,
						size: total,
						sha256,
						storedName,
						createdAt: deps.clock(),
					})
					.run();
			});
			renamedTo = null;
			return {
				fileId: id,
				name: display,
				size: total,
				mime: kind.mime,
				url: noteFileUrl(id),
			};
		} catch (error) {
			return mapFsError(error);
		} finally {
			clearTimeout(timer);
			input.signal?.removeEventListener("abort", onAbort);
			if (handle) await closeQuietly(handle);
			// through a slot and under the deadline: an unlink on a hung share must not hold the request (and its upload slot)
			await io(() => unlink(tmpPath)).catch(() => {});
			if (renamedTo) {
				const moved = renamedTo;
				await io(() => unlink(moved)).catch(() => {});
			}
		}
	}

	/** Whether only this file is gone: the folder of the files still answers. */
	async function isGone(root: string, path: string, error: unknown) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
		const there = (at: string) =>
			io(() => lstat(at)).then(
				() => true,
				(e: NodeJS.ErrnoException) => {
					if (e.code === "ENOENT") return false;
					throw e;
				},
			);
		return (await there(joinInside(root, FILES_DIR))) && !(await there(path));
	}

	/** At most `maxConcurrent` uploads run at the same time: each one holds a temporary file on the storage. */
	async function store(input: StoreInput): Promise<NoteFileInfo> {
		if (active >= maxConcurrent)
			throw new AttachmentFailure(
				429,
				"Too many files are being uploaded; wait a moment and try again",
			);
		active++;
		activeByNote.set(input.noteId, (activeByNote.get(input.noteId) ?? 0) + 1);
		try {
			return await storeOne(input);
		} finally {
			active--;
			const left = (activeByNote.get(input.noteId) ?? 1) - 1;
			if (left <= 0) activeByNote.delete(input.noteId);
			else activeByNote.set(input.noteId, left);
		}
	}

	const rowOf = (fileId: string) =>
		FILE_ID.test(fileId)
			? deps.db.select().from(noteFile).where(eq(noteFile.id, fileId)).get()
			: undefined;

	async function openFile(fileId: string): Promise<OpenedFile> {
		const row = rowOf(fileId);
		if (!row) throw new AttachmentFailure(404, "No such file");
		// A row whose note is gone belongs to nobody (the sweep removes it); trashed notes keep their files until deleted for good.
		if (
			!deps.db
				.select({ id: note.id })
				.from(note)
				.where(eq(note.id, row.noteId))
				.get()
		)
			throw new AttachmentFailure(404, "No such file");
		const { root } = await usableRoot();
		let path: string;
		try {
			path = joinInside(root, FILES_DIR, row.storedName);
		} catch {
			throw new AttachmentFailure(404, "No such file");
		}
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await ioOpen(() =>
				open(path, constants.O_RDONLY | constants.O_NOFOLLOW),
			);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR")
				throw new AttachmentFailure(
					404,
					"The file is missing from the storage",
				);
			return mapFsError(error);
		}
		try {
			const opened = handle;
			const info = await io(() => opened.stat());
			if (!info.isFile() || info.size !== row.size)
				throw new AttachmentFailure(404, "The stored file does not match");
		} catch (error) {
			await closeQuietly(handle);
			return mapFsError(error);
		}
		const inline = isInlineMime(row.mime);
		return {
			name: row.name,
			downloadName: downloadName(row.name, extForMime(row.mime) ?? "bin"),
			mime: row.mime,
			size: row.size,
			inline,
			stream: handle.createReadStream({ autoClose: true }),
		};
	}

	return {
		store,
		open: openFile,
		lookup(fileId) {
			const row = rowOf(fileId);
			return row
				? { name: row.name, storedName: row.storedName, mime: row.mime }
				: null;
		},
		async prepareCopies(fileIds) {
			// Read before the upload is counted: a failure here has nothing to take back.
			const rows = fileIds.map(rowOf);
			active++;
			let released = false;
			const release = () => {
				if (!released) active--;
				released = true;
			};
			const made: string[] = [];
			const discard = async (root: string) => {
				for (const name of made)
					await io(() => unlink(joinInside(root, FILES_DIR, name))).catch(
						() => {},
					);
			};
			const copies = rows.map((row) =>
				row
					? {
							...row,
							id: newId(),
							storedName: `${randomBytes(16).toString("hex")}${extname(row.storedName)}`,
							from: row.storedName,
						}
					: undefined,
			);
			let root = "";
			if (copies.some(Boolean)) {
				root = (
					await usableRoot().catch((error) => {
						release();
						throw error;
					})
				).root;
				try {
					for (const [at, copy] of copies.entries()) {
						if (!copy) continue;
						const from = joinInside(root, FILES_DIR, copy.from);
						const to = joinInside(root, FILES_DIR, copy.storedName);
						try {
							// a second name for the same bytes where the storage can do that: it takes no room and no time
							await io(() => link(from, to)).catch((error) => {
								if (error instanceof DeadlineError) throw error;
								return io(() => copyFile(from, to, constants.COPYFILE_EXCL));
							});
						} catch (error) {
							if (!(await isGone(root, from, error))) throw error;
							copies[at] = undefined;
							continue;
						}
						made.push(copy.storedName);
					}
				} catch (error) {
					await discard(root);
					release();
					return mapFsError(error);
				}
			}
			return {
				ids: copies.map((copy) => copy?.id),
				names: rows.map((row) => row?.name),
				insert(at, noteId) {
					const copy = copies[at];
					if (!copy) return;
					const { from: _, ...row } = copy;
					deps.db
						.insert(noteFile)
						.values({ ...row, noteId, createdAt: deps.clock() })
						.run();
				},
				discard: () => discard(root),
				release,
			};
		},
		async purgeNote(noteId) {
			const rows = deps.db
				.select()
				.from(noteFile)
				.where(eq(noteFile.noteId, noteId))
				.all();
			if (rows.length === 0) return 0;
			const storage = await usableRoot();
			for (const row of rows) {
				await removeStored(storage, row.storedName);
				deps.db.delete(noteFile).where(eq(noteFile.id, row.id)).run();
			}
			return rows.length;
		},
		filesBytes() {
			const row = deps.db
				.select({ total: sql<number>`coalesce(sum(${noteFile.size}), 0)` })
				.from(noteFile)
				.where(
					sql`exists (select 1 from note where note.id = ${noteFile.noteId})`,
				)
				.get();
			return Number(row?.total ?? 0);
		},
		rowCount() {
			return (
				deps.db.select({ n: sql<number>`count(*)` }).from(noteFile).get()?.n ??
				0
			);
		},
		activeUploads(noteId) {
			return noteId === undefined ? active : (activeByNote.get(noteId) ?? 0);
		},
		async sweep() {
			const orphans = deps.db
				.select()
				.from(noteFile)
				.where(
					sql`not exists (select 1 from note where note.id = ${noteFile.noteId})`,
				)
				.all();
			// Files that no row names (an upload whose row was refused and whose cleanup failed, a crash between rename and row)
			// can only be found by reading the share: looked for once a day. An upload that is running now is between its rename
			// and its row for a moment, so nothing of this kind is judged then.
			const at = deps.clock();
			const look = active === 0 && leftoverLookDue(at);
			// With nothing to do the share is not touched at all: the sweep runs every hour, and a NAS would never rest.
			if (orphans.length === 0 && !look) return { rows: 0, files: 0 };
			const storage = await usableRoot();
			const { root, kind } = storage;
			let rows = 0;
			let files = 0;
			for (const row of orphans) {
				if (await removeStored(storage, row.storedName)) files++;
				deps.db.delete(noteFile).where(eq(noteFile.id, row.id)).run();
				rows++;
			}
			if (!look || active > 0) return { rows, files };
			// noted before the look: one that fails halfway waits for tomorrow too
			noteLeftoverLook(at);
			const isKnown = (name: string) =>
				deps.db
					.select({ id: noteFile.id })
					.from(noteFile)
					.where(eq(noteFile.storedName, name))
					.get() !== undefined;
			const found: {
				dir: string;
				name: string;
				mtimeMs: number;
				grace: number;
				isKept: (n: string) => boolean;
			}[] = [];
			// read once for the whole listing: a query for each of thousands of names would hold neod up
			const stored = new Set(
				deps.db
					.select({ name: noteFile.storedName })
					.from(noteFile)
					.all()
					.map((row) => row.name),
			);
			const collect = async (
				dir: string,
				pattern: RegExp,
				grace: number,
				isKept: (n: string) => boolean,
			) => {
				// every name is looked at; the limit is on what one look handles, so that nothing hides behind the known files
				const names = (await io(() => readdir(joinInside(root, dir))))
					.filter((name) => pattern.test(name) && !stored.has(name))
					.slice(0, SWEEP_MAX_ENTRIES);
				for (const name of names) {
					const info = await io(() => lstat(joinInside(root, dir, name))).catch(
						() => null,
					);
					if (info?.isFile())
						found.push({ dir, name, mtimeMs: info.mtimeMs, grace, isKept });
				}
			};
			await collect(FILES_DIR, STORED_NAME, SWEEP_GRACE_MS, isKnown);
			await collect(TMP_DIR, TMP_NAME, TMP_GRACE_MS, () => false);
			if (found.length === 0) return { rows, files };
			// Age is judged by the clock of the share itself (a file made there, only when there is something to judge), not by
			// neo's: a NAS that runs behind would make a fresh file look old. The local disk has neo's own clock.
			const now = kind === "nas" ? await shareClock(root) : deps.clock();
			const stamp = new Date(deps.clock()).toISOString().replace(/[:.]/g, "-");
			for (const { dir, name, mtimeMs, grace, isKept } of found) {
				if (now - mtimeMs < grace) continue;
				// Looked at again right before it goes: a row that appeared meanwhile keeps its file, and so does an upload that
				// started meanwhile.
				if (isKept(name) || active > 0) continue;
				// only a temporary file is deleted; a stored file that no row names may be one a lost database had
				const gone = await (dir === TMP_DIR
					? io(() => unlink(joinInside(root, dir, name))).then(() => true)
					: setAside(root, stamp, name)
				).catch(() => false);
				if (gone) files++;
			}
			return { rows, files };
		},
	};
}

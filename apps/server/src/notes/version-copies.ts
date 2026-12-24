import { randomBytes } from "node:crypto";
import { readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import type { NotesBackupStatus } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { loginDevice, noteVersion, noteVersionRemoved } from "../db/schema.js";
import {
	attachmentIdsOf,
	checkContent,
	checkReadable,
	serializeBackup,
} from "./backup-format.js";
import { createUnanswered, Unanswered } from "./backup-unanswered.js";
import { codeOf, createCopyFiles, sha256, TEMPORARY } from "./copy-files.js";
import type { NoteTreeNode, NoteTreeReader } from "./ports.js";
import {
	ensureDirChain,
	ensureDirs,
	freeBytes,
	isSameStorage,
	joinInside,
	type NotesRoot,
} from "./storage.js";
import { noteNamed } from "./version-copy-names.js";
import { canonicalContent, type NoteVersions } from "./versions.js";

// The kept versions of pages, copied into the Notes storage: `.versions/<page id>/<time>-<version id>.json.gz`, each what a
// page backup holds plus a block `keptVersion`. A writer of its own with a list of its own; the page backup (backup.ts) never
// names anything in `.versions/`. A file is only removed when the list names it, it still holds what was written, and the
// database records that the version was thinned or its page deleted for good: a database that is empty or older removes
// nothing. A file that is not what was written is set aside under another name, never written over.
//
// The storage is looked at when the page backup has just written (the NAS is awake then), and at most once a day for versions
// alone. Every call on it has a deadline; while one has not come back, no run starts.

const FOLDER = ".versions";
const LIST = ".neo-versions.json";
const PAGE_ID = /^[a-z0-9]{12}$/;
const FILE_NAME = /^\d{4}-\d{2}-\d{2} \d{4}-[a-z0-9]{12}\.json\.gz$/;
/** A larger file is not one of ours. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The list is saved after this many files, so that a run that ends early has not lost them all. */
const SAVE_EVERY = 25;
const TICK_MS = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface VersionCopiesDeps {
	db: Db;
	versions: Pick<NoteVersions, "content">;
	tree: NoteTreeReader;
	files: {
		lookup(
			fileId: string,
		): { name: string; storedName: string; mime?: string } | null;
	};
	deleted: { has(id: string): boolean };
	root: () => Promise<NotesRoot>;
	/** The page backup: when it has written, the storage is awake. */
	backup: { status(): NotesBackupStatus };
	clock: () => number;
	fileDeadlineMs?: number;
	/** Whether the storage under `root` still answers (tests). */
	answers?: (root: string) => Promise<boolean>;
	onError?: (what: string, error: unknown) => void;
}

export interface VersionCopies {
	/** One pass now. Never throws. */
	runNow(): Promise<void>;
	/** A pass when it is time for one. Never throws. */
	tick(): Promise<void>;
	/** Looks every minute whether it is time. */
	start(): void;
	/** Resolves once a running pass has ended (it stops at its next file). */
	stop(): Promise<void>;
	/** Why the last pass did not copy everything; null when it did. */
	lastError(): string | null;
}

interface Entry {
	page: string;
	name: string;
	/** What the block about the version was made from. */
	sig: string;
	/** Of the file's bytes. */
	hash: string;
	/** While the file is being written: of the bytes it replaces. */
	was?: string;
}
type List = Record<string, Entry>;

const two = (n: number) => String(n).padStart(2, "0");
/** `YYYY-MM-DD HHMM` in the server's time, for a person who looks at the folder. */
const stampOf = (at: number): string => {
	const d = new Date(at);
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}${two(d.getMinutes())}`;
};

/** Null: not a list of this kind. Lines that could name anything else than a version file are dropped. */
function parseList(text: string): List | null {
	let raw: { version?: unknown; files?: unknown };
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (raw?.version !== 1 || typeof raw.files !== "object" || !raw.files)
		return null;
	const list: List = {};
	for (const [id, value] of Object.entries(raw.files)) {
		const e = value as Partial<Entry> | null;
		if (
			PAGE_ID.test(id) &&
			typeof e?.page === "string" &&
			PAGE_ID.test(e.page) &&
			typeof e.name === "string" &&
			FILE_NAME.test(e.name) &&
			typeof e.sig === "string" &&
			typeof e.hash === "string"
		)
			list[id] = {
				page: e.page,
				name: e.name,
				sig: e.sig,
				hash: e.hash,
				...(typeof e.was === "string" ? { was: e.was } : {}),
			};
	}
	return list;
}

export function createVersionCopies(deps: VersionCopiesDeps): VersionCopies {
	const { db } = deps;
	const calls = createUnanswered(deps.fileDeadlineMs ?? 8000);
	const { io } = calls;
	const answers =
		deps.answers ?? (async (root: string) => (await freeBytes(root)) !== null);

	let lastError: string | null = null;
	let running: Promise<void> | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	let stopped = false;
	/** The backup's `lastOk` the last pass followed. */
	let followed: number | null = null;
	/** When a pass for versions alone is due next. */
	let dailyAt = deps.clock() + DAY;
	/** Passes that failed since the last one that worked: each one makes the wait for the next longer. */
	let failures = 0;
	const wait = () => Math.min(DAY, HOUR * 2 ** Math.min(failures++, 5));
	/** What the database held when everything of it was last in the storage. */
	let copied: string | null = null;
	/** Versions whose files could not be written the last time: the others go first. */
	const failed = new Set<string>();
	/** Storages whose listed files were looked for since the start. */
	const checked = new Set<string>();

	const rows = () =>
		db
			.select({
				id: noteVersion.id,
				noteId: noteVersion.noteId,
				at: noteVersion.at,
				device: noteVersion.device,
				reason: noteVersion.reason,
				name: noteVersion.name,
			})
			.from(noteVersion)
			.all();
	type Version = ReturnType<typeof rows>[number];
	const exists = (id: string) =>
		db
			.select({ id: noteVersion.id })
			.from(noteVersion)
			.where(eq(noteVersion.id, id))
			.get() !== undefined;
	const signature = (row: Version) =>
		sha256(JSON.stringify([row.at, row.reason, row.name]));
	const state = () =>
		sha256(
			JSON.stringify([
				rows().map((r) => [r.id, signature(r)]),
				db.select({ id: noteVersionRemoved.id }).from(noteVersionRemoved).all(),
				deps.tree.nodes().map((n) => n.id),
			]),
		);

	const { present, hashAt, write } = createCopyFiles(calls, MAX_FILE_BYTES);

	/** The file of one version. */
	function compose(row: Version, node: NoteTreeNode): Buffer {
		const content = deps.versions.content(row.id);
		checkContent(content);
		const ancestors: { id: string; title: string }[] = [];
		let cur = node.parentId;
		while (cur !== null && ancestors.length < 64) {
			const parent = deps.tree.get(cur);
			if (!parent) break;
			ancestors.unshift({ id: parent.id, title: parent.title });
			cur = parent.parentId;
		}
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
		const page = JSON.parse(
			serializeBackup({
				id: node.id,
				title: node.title,
				parentId: node.parentId,
				ancestors,
				tags: node.tags ?? [],
				createdAt: node.createdAt ?? null,
				updatedAt: row.at,
				trashedAt: node.trashedAt,
				content,
				files,
			}),
		) as object;
		const device =
			row.device === "assistant"
				? "Assistant"
				: (db
						.select({ id: loginDevice.id, name: loginDevice.name })
						.from(loginDevice)
						.all()
						.find((d) => d.id === row.device)?.name ?? null);
		const text = `${canonicalContent({
			...page,
			keptVersion: {
				id: row.id,
				at: row.at,
				device,
				reason: row.reason,
				name: row.name,
			},
		})}\n`;
		checkReadable(text, files.length);
		if (Buffer.byteLength(text) > MAX_FILE_BYTES)
			throw new Error("A version is too large to be copied (over 64 MiB)");
		return gzipSync(text);
	}

	/** One pass. Returns what it could not copy; throws what ends it. */
	async function pass(resolved: NotesRoot): Promise<string | null> {
		const root = resolved.root as string;
		const key = `${resolved.kind}:${resolved.share ?? ""}:${root}`;
		calls.on(key, "the notes storage");
		const wanted = rows();
		// neod's own folder may not be there before the first page was backed up: a folder that is missing does not answer.
		// (A share's folder is never made here: one that is gone is an error.)
		if (resolved.kind === "local") {
			if (wanted.length > 0) await ensureDirs(resolved);
			else if ((await present(root)) === null) return null;
		}
		if (!(await answers(root))) throw new Error("The storage is not answering");
		const folder = joinInside(root, FOLDER);
		const listPath = joinInside(folder, LIST);
		const there = await present(folder);
		if (there === null && wanted.length === 0) return null;
		/** The mount may go, or another share be chosen, at any time: then nothing more is done here. */
		const stillHere = async () => {
			if (stopped) throw new Error("neod is stopping");
			if (!isSameStorage(resolved, await deps.root().catch(() => null)))
				throw new Error("The notes storage changed; neod copies again");
		};
		await stillHere();
		await ensureDirs(resolved);
		await io(ensureDirChain(root, [FOLDER]));
		/** The first call for one version that failed: the others are still done, then this ends the pass. */
		let failure: { error: unknown } | null = null;
		/** One that did not answer ends the pass at once, and so does a storage that is gone. */
		const keepFailure = async (id: string, error: unknown) => {
			failed.add(id);
			if (error instanceof Unanswered) throw error;
			await stillHere();
			failure ??= { error };
		};

		let list: List = {};
		const note = (keep: boolean) =>
			noteNamed(
				db,
				key,
				{
					pages: Object.values(list).map((entry) => entry.page),
					versions: Object.keys(list),
				},
				deps.clock(),
				keep,
			);
		try {
			const read = parseList(await io(readFile(listPath, "utf8")));
			if (read === null)
				throw new Error(
					`The list of copied versions (${FOLDER}/${LIST}) is damaged or of another version of neod; move it away to start a new one`,
				);
			list = read;
			note(false);
		} catch (error) {
			if (codeOf(error) !== "ENOENT") throw error;
		}
		for (const name of await io(readdir(folder)))
			if (TEMPORARY.test(name))
				await io(unlink(joinInside(folder, name))).catch((error) => {
					if (error instanceof Unanswered) throw error;
				});

		/** Whether the file with this hash is what the list says neod wrote. */
		const ours = (hash: string, entry: Entry | undefined) =>
			hash === entry?.hash || hash === entry?.was;
		let dirty = 0;
		const save = async () => {
			if (dirty === 0) return;
			await stillHere();
			// Before the list names it, so that nothing it names is forgotten; after, only what it names is kept.
			note(true);
			await write(
				folder,
				folder,
				LIST,
				Buffer.from(`${JSON.stringify({ version: 1, files: list })}\n`),
			);
			note(false);
			dirty = 0;
		};

		// -- what was removed on purpose --
		const thinned = new Set(
			db
				.select({ id: noteVersionRemoved.id })
				.from(noteVersionRemoved)
				.all()
				.map((r) => r.id),
		);
		const have = new Set(wanted.map((r) => r.id));
		const emptied = new Set<string>();
		for (const [id, entry] of Object.entries(list)) {
			if (have.has(id) || !(thinned.has(id) || deps.deleted.has(entry.page)))
				continue;
			try {
				await stillHere();
				const dir = joinInside(folder, entry.page);
				const info = await present(dir);
				if (info?.isDirectory()) {
					const file = joinInside(dir, entry.name);
					// one that was changed by hand is not ours to remove
					const found = await hashAt(file);
					if (found !== null && ours(found, entry)) await io(unlink(file));
					emptied.add(dir);
				}
				delete list[id];
				dirty += 1;
			} catch (error) {
				await keepFailure(id, error);
			}
		}
		for (const dir of emptied)
			await io(rmdir(dir)).catch((error) => {
				if (error instanceof Unanswered) throw error;
			});

		// -- what is missing or has changed --
		const lookFor = !checked.has(key);
		let skipped: string | null = null;
		/** Named in the list, not yet written. */
		let batch: {
			id: string;
			dir: string;
			sig: string;
			entry: Entry;
			bytes: Buffer;
		}[] = [];
		// The list is saved before the files are written: a process that ends in between leaves no file the list does not
		// know, and knows both what a file held and what it was about to hold.
		const writeBatch = async () => {
			await save();
			for (const { id, dir, sig, entry, bytes } of batch) {
				try {
					await stillHere();
					const target = joinInside(dir, entry.name);
					const old = await hashAt(target);
					if (old !== null && !ours(old, entry))
						await io(
							rename(
								target,
								joinInside(
									dir,
									`${entry.name}.other-${randomBytes(4).toString("hex")}`,
								),
							),
						);
					await write(folder, dir, entry.name, bytes);
					const { was: _, ...written } = entry;
					list[id] = { ...written, sig };
					dirty += 1;
					failed.delete(id);
				} catch (error) {
					await keepFailure(id, error);
				}
			}
			batch = [];
		};
		const order = [...wanted].sort(
			(a, b) => Number(failed.has(a.id)) - Number(failed.has(b.id)),
		);
		for (const row of order) {
			const node = deps.tree.get(row.noteId);
			if (!node) continue;
			const sig = signature(row);
			const entry = list[row.id];
			if (entry?.sig === sig) {
				if (!lookFor) continue;
				const file = joinInside(folder, entry.page, entry.name);
				if (await present(file)) continue;
			}
			let bytes: Buffer;
			try {
				bytes = compose(row, node);
			} catch (error) {
				// thinned or deleted since this pass began
				if (!exists(row.id)) continue;
				// this version alone cannot be copied
				deps.onError?.("a page version cannot be copied", error);
				skipped = `A version of "${node.title}" cannot be copied`;
				continue;
			}
			try {
				await stillHere();
				const dir = await io(ensureDirChain(root, [FOLDER, row.noteId]));
				const name = entry?.name ?? `${stampOf(row.at)}-${row.id}.json.gz`;
				const hash = sha256(bytes);
				const old = await hashAt(joinInside(dir, name));
				const planned = { page: row.noteId, name, hash };
				dirty += 1;
				if (old === hash) {
					list[row.id] = { ...planned, sig };
					continue;
				}
				// no signature until it is written: the next pass writes it
				const next = {
					...planned,
					sig: "",
					...(old !== null && ours(old, entry) ? { was: old } : {}),
				};
				list[row.id] = next;
				batch.push({ id: row.id, dir, sig, entry: next, bytes });
				if (batch.length >= SAVE_EVERY) await writeBatch();
			} catch (error) {
				await keepFailure(row.id, error);
			}
		}
		await writeBatch();
		await save();
		if (failure) throw (failure as { error: unknown }).error;
		checked.add(key);
		return skipped;
	}

	async function run(): Promise<void> {
		dailyAt = deps.clock() + DAY;
		try {
			// an earlier call is still out: it could land on top of what a new pass does
			if (calls.count() > 0) {
				dailyAt = deps.clock() + HOUR;
				return;
			}
			const resolved = await deps.root();
			if (
				(resolved.kind !== "nas" && resolved.kind !== "local") ||
				!resolved.root
			) {
				// the page backup says why the storage is not there
				lastError = null;
				dailyAt = deps.clock() + wait();
				return;
			}
			const before = state();
			lastError = await pass(resolved);
			copied = before;
			failures = 0;
		} catch (error) {
			dailyAt = deps.clock() + wait();
			copied = null;
			const why = error instanceof Error ? error.message : "unknown error";
			lastError = `Page versions were not copied: ${why}`;
			deps.onError?.("the page versions were not copied", error);
		}
	}

	const runNow = (): Promise<void> => {
		running ??= run().finally(() => {
			running = null;
		});
		return running;
	};

	const tick = async (): Promise<void> => {
		try {
			const ok = deps.backup.status().lastOk;
			if (ok !== null && ok !== followed) {
				followed = ok;
				await runNow();
			} else if (deps.clock() >= dailyAt && state() !== copied) await runNow();
		} catch (error) {
			deps.onError?.("the page versions were not copied", error);
		}
	};

	return {
		runNow,
		tick,
		start() {
			timer ??= setInterval(() => void tick(), TICK_MS);
			timer.unref();
		},
		stop() {
			stopped = true;
			if (timer) clearInterval(timer);
			return running ?? Promise.resolve();
		},
		lastError: () => lastError,
	};
}

import { randomBytes } from "node:crypto";
import { readdir, rename, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { NotesBackupStatus } from "@neo/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { noteDatabase, noteDatabaseVersion } from "../db/schema.js";
import { createUnanswered, Unanswered } from "./backup-unanswered.js";
import { createCopyFiles, sha256, TEMPORARY } from "./copy-files.js";
import {
	copyRecords,
	type Kind,
	saveCopyRecords,
} from "./database-copy-names.js";
import {
	type DatabaseRow,
	type HistoryFile,
	MAX_DATABASE_BYTES,
	makeDatabaseFile,
	makeHistoryFile,
} from "./database-format.js";
import type { NoteTreeNode, NoteTreeReader } from "./ports.js";
import {
	ensureDirChain,
	ensureDirs,
	freeBytes,
	isSameStorage,
	joinInside,
	type NotesRoot,
	ORPHANED,
} from "./storage.js";
import { storedJson, undamaged } from "./stored.js";

// The copy of every Notes database in the Notes storage: `.databases/<database id>.json` and, when there are kept versions of
// its columns, `.databases/<database id>.history.json.gz` (database-format.ts). A writer of its own, as version-copies.ts is
// one; the page backup (backup.ts) never names anything in `.databases/`. Editing never waits for it.
//
// A change is written 5 s after the last one and at most 60 s after the first, as a page is. The storage is only looked at
// when something is to be written, once after a start, and (for versions that thinning removed) when the page backup has
// just written or once a day.
//
// Which bytes neod has put where is remembered in neod's own database, not beside the files: a database that was restored
// from an older copy then remembers older bytes, so the newer file on the share is not one it wrote. A file is only written
// over or deleted when it holds what is remembered; anything else in the place of a copy, and any copy of a database this
// one does not know, is moved to `.orphaned/<timestamp>/.databases/`. Every call on the storage has a deadline, and while
// one has not come back no run starts.

const FOLDER = ".databases";
const COPY = /^([a-z0-9]{12})\.(json|history\.json\.gz)$/;
const TICK_MS = 5000;
const AT_MOST_MS = 60_000;
/** So many entries are read, then the server does other things. */
const SLICE = 500;
/** So often a file is made anew when its database changed while it was made; then the next pass does. */
const ATTEMPTS = 3;
const RETRY_MS = 30_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface DatabaseCopiesDeps {
	db: Db;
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

export interface DatabaseCopies {
	/** One pass now. Never throws. */
	runNow(): Promise<void>;
	/** A pass when it is time for one. Never throws. */
	tick(): Promise<void>;
	/** Looks every five seconds whether it is time. */
	start(): void;
	/** Resolves once a running pass has ended (it stops at its next database). */
	stop(): Promise<void>;
	/** Why the last pass did not copy everything; null when it did. */
	lastError(): string | null;
}

const FILES_IN_DATA = [
	/\/api\/notes\/files\/([a-z0-9]{12})(?![a-z0-9])/g,
	/"fileId":"([a-z0-9]{12})"/g,
];

const fileName = (id: string, kind: Kind) =>
	kind === "json" ? `${id}.json` : `${id}.history.json.gz`;

const storageKey = (resolved: NotesRoot) =>
	`${resolved.kind}:${resolved.share ?? ""}:${resolved.root}`;

export function createDatabaseCopies(deps: DatabaseCopiesDeps): DatabaseCopies {
	const { db, clock } = deps;
	const client = db.$client;
	const calls = createUnanswered(deps.fileDeadlineMs ?? 8000);
	const { io } = calls;
	const { present, hashAt, write } = createCopyFiles(calls, MAX_DATABASE_BYTES);
	const answers =
		deps.answers ?? (async (root: string) => (await freeBytes(root)) !== null);

	let lastError: string | null = null;
	let running: Promise<void> | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	let stopped = false;
	/** The backup's `lastOk` the last tick saw. */
	let followed: number | null = null;
	let looked = false;
	let failures = 0;
	let retryAt = 0;
	let dailyAt = clock() + DAY;
	/** The change that waits to be written: when it was first seen, and what the last tick saw. */
	let since: number | null = null;
	let seen: string | null = null;
	/** What the databases were when everything of them was last in the storage, and which storage. */
	let copied: { soon: string; full: string; key: string } | null = null;
	/** Per storage: what each database was when it was copied there. */
	const done = new Map<string, Map<string, string>>();
	/** Databases whose files could not be written the last time: the others go first. */
	const failed = new Set<string>();
	/** Storages whose files were looked at since the start. */
	const checked = new Set<string>();

	const ids = () =>
		db
			.select({ id: noteDatabase.noteId })
			.from(noteDatabase)
			.orderBy(asc(noteDatabase.noteId))
			.all()
			.map((r) => r.id);

	const foldersOf = (node: NoteTreeNode) => {
		const folders: { id: string; title: string }[] = [];
		let cur = node.parentId;
		while (cur !== null && folders.length < 64) {
			const parent = deps.tree.get(cur);
			if (!parent) break;
			folders.unshift({ id: parent.id, title: parent.title });
			cur = parent.parentId;
		}
		return folders;
	};

	/**
	 * What the files of one database are made from, in short: `soon` changes with what is to be written at once, `full`
	 * also with a kept version that went.
	 */
	function signature(id: string): { soon: string; full: string } {
		const node = deps.tree.get(id);
		const row = db
			.select({ rev: noteDatabase.rev, updatedAt: noteDatabase.updatedAt })
			.from(noteDatabase)
			.where(eq(noteDatabase.noteId, id))
			.get();
		const versions = db
			.select({
				id: noteDatabaseVersion.id,
				name: noteDatabaseVersion.name,
				reason: noteDatabaseVersion.reason,
			})
			.from(noteDatabaseVersion)
			.where(eq(noteDatabaseVersion.databaseId, id))
			.orderBy(asc(noteDatabaseVersion.id))
			.all();
		const soon = JSON.stringify([
			id,
			row?.rev,
			row?.updatedAt,
			node && [
				node.title,
				node.updatedAt,
				node.trashedAt,
				node.tags,
				foldersOf(node),
			],
			versions.filter((v) => v.name !== null),
		]);
		return { soon, full: soon + JSON.stringify(versions) };
	}

	function state(): { soon: string; full: string } {
		const all = ids().map(signature);
		return {
			soon: sha256(all.map((s) => s.soon).join("\n")),
			full: sha256(all.map((s) => s.full).join("\n")),
		};
	}

	/**
	 * The entries of a database, a slice at a time: all of a large one in one go would stop the server for a quarter of a
	 * second. A change between two slices makes the database differ from what this pass saw of it, so it is copied again.
	 */
	async function readEntries(id: string): Promise<DatabaseRow[]> {
		const order = client
			.prepare(
				"select rowid from note_entry where database_id = ? order by sort, id",
			)
			.pluck()
			.all(id) as number[];
		const slice = client.prepare(
			`select id, title, data, sort, created_at as createdAt, updated_at as updatedAt,
				deleted_at as deletedAt, page_id as pageId
				from note_entry where database_id = ? and rowid in (select value from json_each(?))
				order by sort, id`,
		);
		const rows: DatabaseRow[] = [];
		for (let i = 0; i < order.length; i += SLICE) {
			const part = JSON.stringify(order.slice(i, i + SLICE));
			rows.push(...(slice.all(id, part) as DatabaseRow[]));
			await new Promise((resolve) => setImmediate(resolve));
		}
		return rows;
	}

	/** The bytes of `<id>.json`, or null when the database changed while its entries were read. */
	async function compose(id: string): Promise<Buffer | null> {
		const node = deps.tree.get(id);
		const database = undamaged("database", id, () =>
			db.select().from(noteDatabase).where(eq(noteDatabase.noteId, id)).get(),
		);
		if (!node || !database) throw new Error("The database is not there");
		const rows = await readEntries(id);
		// Half before a change and half after is a state the database never had.
		const rev = db
			.select({ rev: noteDatabase.rev })
			.from(noteDatabase)
			.where(eq(noteDatabase.noteId, id))
			.get()?.rev;
		if (rev !== database.rev) return null;
		const named = new Set<string>();
		return makeDatabaseFile(
			{
				id,
				title: node.title,
				folders: foldersOf(node),
				tags: node.tags ?? [],
				createdAt: node.createdAt ?? null,
				updatedAt: Math.max(node.updatedAt ?? 0, database.updatedAt),
				trashedAt: node.trashedAt,
				rev: database.rev,
				schema: database.schema as Record<string, unknown>,
			},
			rows,
			() =>
				[...named].sort().flatMap((fileId) => {
					const found = deps.files.lookup(fileId);
					return found
						? [
								{
									id: fileId,
									name: found.name,
									storedName: found.storedName,
									...(found.mime ? { mime: found.mime } : {}),
								},
							]
						: [];
				}),
			(row) => {
				for (const pattern of FILES_IN_DATA)
					for (const match of row.data.matchAll(pattern))
						named.add(match[1] as string);
			},
		);
	}

	/** The bytes of the history file, or null when nothing is kept; `damaged` when a version could not be read. */
	async function composeHistory(
		id: string,
	): Promise<{ bytes: Buffer | null; damaged: boolean }> {
		const rows = db
			.select()
			.from(noteDatabaseVersion)
			.where(eq(noteDatabaseVersion.databaseId, id))
			.orderBy(
				asc(noteDatabaseVersion.at),
				asc(noteDatabaseVersion.keptAt),
				sql`rowid`,
			)
			.all();
		const versions: HistoryFile["versions"] = [];
		let damaged = false;
		for (const row of rows) {
			try {
				const json = await promisify(gunzip)(row.content);
				if (sha256(json) !== row.sha256) throw new Error("Not what was saved");
				versions.push({
					id: row.id,
					at: row.at,
					reason: row.reason,
					name: row.name,
					schema: storedJson(
						json.toString("utf8"),
						"version of a database",
						row.id,
					),
				});
			} catch (error) {
				deps.onError?.("a version of a database cannot be copied", error);
				damaged = true;
			}
		}
		return {
			bytes: versions.length ? await makeHistoryFile(id, versions) : null,
			damaged,
		};
	}

	/** One pass. Returns what it could not copy; throws what ends it. */
	async function pass(resolved: NotesRoot): Promise<string | null> {
		const root = resolved.root as string;
		const key = storageKey(resolved);
		calls.on(key, "the notes storage");
		const wanted = ids();
		// neod's own folder may not be there before the first page was backed up: a folder that is missing does not answer.
		// (A share's folder is never made here: one that is gone is an error.)
		if (resolved.kind === "local") {
			if (wanted.length > 0) await ensureDirs(resolved);
			else if ((await present(root)) === null) return null;
		}
		if (!(await answers(root))) throw new Error("The storage is not answering");
		const folder = joinInside(root, FOLDER);
		const storages = copyRecords(db);
		const known = storages[key] ?? {};
		storages[key] = known;
		const lookFor = !checked.has(key);
		const memo = done.get(key) ?? new Map<string, string>();
		done.set(key, memo);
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
		const names = await io(readdir(folder));
		for (const name of names)
			if (TEMPORARY.test(name))
				await io(unlink(joinInside(folder, name))).catch((error) => {
					if (error instanceof Unanswered) throw error;
				});

		const stamp = new Date(clock()).toISOString().replace(/[:.]/g, "-");
		/** Moves what is in the place of a copy out of the way. Nothing is written over. */
		const setAside = async (name: string) => {
			await stillHere();
			const aside = await io(ensureDirChain(root, [ORPHANED, stamp, FOLDER]));
			let target = joinInside(aside, name);
			if ((await present(target)) !== null)
				target = joinInside(aside, `${name}.${randomBytes(4).toString("hex")}`);
			await io(rename(joinInside(folder, name), target));
		};

		// -- copies of databases that are not there --
		const have = new Set(wanted);
		/** The first call on the storage that failed: the rest is still done, then this ends the pass. */
		let failure: { error: unknown } | null = null;
		/** One that did not answer ends the pass at once, and so does a storage that is gone. */
		const note = async (error: unknown) => {
			if (error instanceof Unanswered) throw error;
			await stillHere();
			failure ??= { error };
		};
		/** Files that could not be removed or set aside: what was written there stays remembered. */
		const stuck = new Set<string>();
		for (const name of names) {
			const match = COPY.exec(name);
			if (!match) continue;
			const [, id, suffix] = match as unknown as [string, string, string];
			if (have.has(id)) continue;
			const ours = known[id]?.[suffix === "json" ? "json" : "history"] ?? [];
			try {
				const hash = await hashAt(joinInside(folder, name));
				if (hash === null) continue;
				await stillHere();
				// deleted only when this database says so, and the file is what was written
				if (deps.deleted.has(id) && ours.includes(hash))
					await io(unlink(joinInside(folder, name)));
				else await setAside(name);
			} catch (error) {
				stuck.add(id);
				await note(error);
			}
		}
		for (const id of Object.keys(known))
			if (!have.has(id) && !stuck.has(id)) {
				delete known[id];
				saveCopyRecords(db, storages, clock());
			}

		/** Makes one file hold `bytes` (null: not be there). */
		const put = async (id: string, kind: Kind, bytes: Buffer | null) => {
			const name = fileName(id, kind);
			const target = joinInside(folder, name);
			const mine = known[id] ?? {};
			known[id] = mine;
			const ours = mine[kind] ?? [];
			const hash = bytes === null ? null : sha256(bytes);
			const remember = (hashes: string[]) => {
				if (hashes.length) mine[kind] = hashes;
				else delete mine[kind];
				saveCopyRecords(db, storages, clock());
			};
			// written last time, and not to be looked at again: the storage is left alone
			if (!lookFor && ours.join() === (hash ?? "")) return;
			let current = await hashAt(target);
			if (current !== null && current !== hash && !ours.includes(current)) {
				await setAside(name);
				current = null;
			}
			await stillHere();
			if (current === hash) {
				remember(hash === null ? [] : [hash]);
			} else if (bytes === null) {
				await io(unlink(target));
				remember([]);
			} else {
				// both, until the new one is in place: a run that ends in between knows either as its own
				remember(
					current === null ? [hash as string] : [current, hash as string],
				);
				await write(folder, folder, name, bytes);
				remember([hash as string]);
			}
		};

		let skipped: string | null = null;
		const order = [...wanted].sort(
			(a, b) => Number(failed.has(a)) - Number(failed.has(b)),
		);
		for (const id of order) {
			const sig = signature(id).full;
			if (memo.get(id) === sig) continue;
			const title = deps.tree.get(id)?.title;
			// deleted for good while this pass ran: the next one removes its files
			if (title === undefined) continue;
			let bytes: Buffer | null = null;
			let history: Awaited<ReturnType<typeof composeHistory>>;
			try {
				for (let i = 0; i < ATTEMPTS && bytes === null; i++)
					bytes = await compose(id);
				// still changing: the next pass sees it as changed
				if (bytes === null) continue;
				history = await composeHistory(id);
			} catch (error) {
				// this database alone cannot be copied
				deps.onError?.("a database cannot be copied", error);
				skipped = `The database "${title}" cannot be copied`;
				continue;
			}
			await stillHere();
			try {
				await put(id, "json", bytes);
				// With a damaged version, what is there may hold more than what can be written now: it is left alone.
				const target = joinInside(folder, fileName(id, "history"));
				if (!history.damaged || (await present(target)) === null)
					await put(id, "history", history.bytes);
				failed.delete(id);
			} catch (error) {
				failed.add(id);
				await note(error);
				continue;
			}
			if (history.damaged)
				skipped = `A kept version of the database "${title}" is damaged and was not copied`;
			else memo.set(id, sig);
		}
		if (failure) throw (failure as { error: unknown }).error;
		checked.add(key);
		return skipped;
	}

	/** Longer after each failure in a row, at most an hour. */
	const backOff = () => {
		retryAt = clock() + Math.min(HOUR, RETRY_MS * 2 ** Math.min(failures++, 7));
	};

	async function run(): Promise<void> {
		looked = true;
		since = null;
		dailyAt = clock() + DAY;
		try {
			// an earlier call is still out: it could land on top of what a new pass does
			if (calls.count() > 0) return backOff();
			const resolved = await deps.root();
			if (
				(resolved.kind !== "nas" && resolved.kind !== "local") ||
				!resolved.root
			) {
				// the page backup says why the storage is not there
				lastError = null;
				copied = null;
				return backOff();
			}
			const before = state();
			lastError = await pass(resolved);
			copied = { ...before, key: storageKey(resolved) };
			failures = 0;
		} catch (error) {
			backOff();
			copied = null;
			const why = error instanceof Error ? error.message : "unknown error";
			lastError = `Databases were not copied: ${why}`;
			deps.onError?.("the databases were not copied", error);
		}
	}

	const runNow = (): Promise<void> => {
		running ??= run().finally(() => {
			running = null;
		});
		return running;
	};

	/** Whether it is time: see the top of the file. */
	async function due(): Promise<boolean> {
		if (!looked) return true;
		const now = clock();
		const ok = deps.backup.status().lastOk;
		const awake = ok !== null && ok !== followed;
		followed = ok;
		// a clock set back must not put the next try off for long
		if (failures > 0 && now < retryAt && retryAt - now <= HOUR && !awake)
			return false;
		// what could not be copied, or waits for the storage
		if (copied === null) return true;
		const current = state();
		if (current.soon !== copied.soon) {
			if (since === null || now < since) since = now;
			const quiet = current.soon === seen;
			seen = current.soon;
			return quiet || now - since >= AT_MOST_MS;
		}
		since = null;
		if (current.full !== copied.full) return awake || now >= dailyAt;
		// another share: the page backup has just written there
		return awake && storageKey(await deps.root()) !== copied.key;
	}

	const tick = async (): Promise<void> => {
		if (stopped || running) return;
		try {
			if (await due()) await runNow();
		} catch (error) {
			deps.onError?.("the databases were not copied", error);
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

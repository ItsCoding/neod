import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	truncate,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate as breathe } from "node:timers/promises";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
	MemoryId,
	type MemoryLocation,
	type MemoryRow,
	NeoError,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { memorySession, setting } from "../db/schema.js";
import { MemoryLater, MemoryStopped } from "./errors.js";
import type { ProjectKeys } from "./keys.js";
import { type MemoryLocations, RAW_MARKER, type RawPlace } from "./location.js";

// The conversations: one file per session, `<project id>/<session id>.mem`, one frame per row:
//
//   4 bytes  length of the sealed part, little endian
//   12 bytes nonce
//   sealed   AES-256-GCM of the zstd of the row's JSON, with the tag at its end
//
// The seal binds the project id, the session id and the row's number (which is the frame's position, from 1), so a frame
// opens nowhere else. `memory_session.bytes` says how much of the file counts: a longer file is cut back at the next write.
// The same form on disk and NAS.

export interface RawSession {
	id: string;
	projectId: string;
}

export interface AppendOptions {
	/** Asked before writing and again in the same step as the count is kept: false refuses the rows. Synchronous. */
	allowed?: () => boolean;
	/** Runs in that step, with the rows that were new. Synchronous. */
	onStored?: (fresh: MemoryRow[]) => void;
}

/** What stayed on the place a move came from, because neod does not know it. Numbers only. */
export type MoveLeft = {
	files: number;
	bytes: number;
};

const NOTHING_LEFT: MoveLeft = { files: 0, bytes: 0 };
const LEFT_KEY = "memory.left";

/** What the last move left behind; undefined: nothing. */
export function leftBehind(db: Db): MoveLeft | undefined {
	const value = db.select().from(setting).where(eq(setting.key, LEFT_KEY)).get()
		?.value as MoveLeft | undefined;
	return value && value.files > 0 ? value : undefined;
}

export interface MoveProgress {
	to: MemoryLocation;
	doneBytes: number;
	totalBytes: number;
}

export interface RawStore {
	/**
	 * Adds the rows that are not there yet (by their uuid), numbered in the order they come. The session row must exist.
	 * Throws `MemoryLater` (try again) or `MemoryStopped` (not allowed); either way nothing of the call counts.
	 */
	append(
		session: RawSession,
		rows: MemoryRow[],
		options?: AppendOptions,
	): Promise<{ stored: number; known: number }>;
	/** The rows from number `from` on, at most `count`. Row `i` of the result has the number `from + i`. */
	read(session: RawSession, from: number, count: number): Promise<MemoryRow[]>;
	/** Removes the session's file. Not its row. */
	removeSession(session: RawSession): Promise<void>;
	/** Removes all files of a project, and its key. */
	removeProject(project: string): Promise<void>;
	/** Both of the above, for many at once. Throws `MemoryLater` when a place could not be reached; the keys go anyway. */
	purge(projects: string[], sessions: RawSession[]): Promise<void>;
	/**
	 * Deletes for good, with nothing written to the project in between: the files of these sessions (null: of the whole
	 * project), then the key when nothing stored is left, then `rows`, which deletes them from the database (synchronous).
	 * Throws `MemoryLater` when a place could not be reached; key and rows are gone then too.
	 */
	erase(
		project: string,
		sessions: string[] | null,
		rows: () => void,
		/** `folder`: when nothing stored is left, the project's folder goes too, whatever is in it. */
		options?: { folder?: boolean },
	): Promise<void>;
	/**
	 * Copies everything to the other place, checks it, switches over, then removes from the old place what it has copied
	 * and checked, and nothing else; returns what stayed there. An aborted `signal` stops the copying and leaves the move
	 * to be gone on with (`resume`).
	 */
	moveTo(
		target: MemoryLocation,
		onProgress?: (progress: MoveProgress) => void,
		signal?: AbortSignal,
	): Promise<MoveLeft>;
	/** After a restore: a file of the backup's copy that no row knows is put where nothing has its name. */
	putBackUnknown(session: RawSession, copy: string): Promise<void>;
	/** The owner's Stop: ends a move that runs or waits; everything stays where it was, what was copied goes. */
	stopMove(): Promise<void>;
	/**
	 * For the time after a restore of neod, when the database is older than the files. A session whose file is not there gets
	 * the one of `copy` (the backup's folder of conversations; null: none is to be put back), and the rows a file holds beyond
	 * the database's count are counted again. A file that is there is never written to. "missing": no file, and none put back.
	 * Throws `MemoryLater`.
	 */
	takeBack(
		session: RawSession,
		copy: string | null,
	): Promise<"there" | "missing">;
	/** Goes on with a move or a clean-up that a restart or an error cut off. */
	resume(): Promise<void>;
	moveProgress(): MoveProgress | null;
}

export interface RawStoreDeps {
	db: Db;
	keys: ProjectKeys;
	places: MemoryLocations;
	/** Writes all of `data` at `position`; tests replace it to fill the disk or to act in the middle of a write. */
	write?: (handle: FileHandle, data: Buffer, position: number) => Promise<void>;
	/** Counts that rows were stored, in the step that stores them (`count`) and after it (`note`, which must not throw). */
	written?: { count(): void; note(): void };
	/** What was deleted for good, from the list of decisions: its files go from an old place too. */
	deleted?: () => { projects: Set<string>; sessions: Set<string> };
	/** True while nothing may be moved (a restore is not done with). */
	holdMoves?: () => boolean;
	/** How many sessions' row ids are kept in memory, and how many ids in all. */
	cacheSessions?: number;
	cacheUuids?: number;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

const HEAD = 4 + 12;
const TAG = 16;
/** More than any row can be: a longer length is damage, not a frame. */
const MAX_SEALED = 4 * 1024 * 1024;
/** After this many bytes of sealing or opening, others get a turn. */
const BREATH = 256 * 1024;

const aad = (session: RawSession, number: number) =>
	Buffer.from(
		`neo-memory 1\n${session.projectId}\n${session.id}\n${number}`,
		"utf8",
	);

function seal(
	key: Buffer,
	session: RawSession,
	number: number,
	row: MemoryRow,
): Buffer {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(aad(session, number));
	const sealed = Buffer.concat([
		cipher.update(zstdCompressSync(Buffer.from(JSON.stringify(row), "utf8"))),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	const length = Buffer.alloc(4);
	length.writeUInt32LE(sealed.length);
	return Buffer.concat([length, nonce, sealed]);
}

function unseal(
	key: Buffer,
	session: RawSession,
	number: number,
	frame: Buffer,
): MemoryRow {
	const decipher = createDecipheriv(
		"aes-256-gcm",
		key,
		frame.subarray(4, HEAD),
	);
	decipher.setAAD(aad(session, number));
	decipher.setAuthTag(frame.subarray(frame.length - TAG));
	const packed = Buffer.concat([
		decipher.update(frame.subarray(HEAD, frame.length - TAG)),
		decipher.final(),
	]);
	return JSON.parse(
		zstdDecompressSync(packed, { maxOutputLength: MAX_SEALED }).toString(
			"utf8",
		),
	) as MemoryRow;
}

/** The complete frames of a file's content. */
function framesOf(content: Buffer): Buffer[] {
	const frames: Buffer[] = [];
	let at = 0;
	while (at + HEAD <= content.length) {
		const length = content.readUInt32LE(at);
		const end = at + HEAD + length;
		if (length < TAG || length > MAX_SEALED || end > content.length) break;
		frames.push(content.subarray(at, end));
		at = end;
	}
	return frames;
}

const ignoreMissing = (error: unknown) => {
	if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
};

/** The move was stopped; nothing is wrong. */
export class MoveStopped extends Error {
	constructor() {
		super("the move was stopped");
		this.name = "MoveStopped";
	}
}

const samePlace = (a: RawPlace, b: RawPlace) =>
	JSON.stringify(a) === JSON.stringify(b);

const sizeOf = async (path: string) => {
	const found = await stat(path).catch(ignoreMissing);
	return found ? found.size : 0;
};

/** The first `length` bytes of a file, or what there is of them. */
async function readUpTo(path: string, length: number): Promise<Buffer> {
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW,
	).catch(ignoreMissing);
	if (!handle) return Buffer.alloc(0);
	try {
		const buffer = Buffer.alloc(Math.min(length, (await handle.stat()).size));
		let done = 0;
		while (done < buffer.length) {
			const { bytesRead } = await handle.read(
				buffer,
				done,
				buffer.length - done,
				done,
			);
			if (bytesRead === 0) break;
			done += bytesRead;
		}
		return buffer.subarray(0, done);
	} finally {
		await handle.close();
	}
}

const writeAll = async (handle: FileHandle, data: Buffer, position: number) => {
	let done = 0;
	while (done < data.length) {
		const { bytesWritten } = await handle.write(
			data,
			done,
			data.length - done,
			position + done,
		);
		done += bytesWritten;
	}
};

/** One after the other per key. */
function keyedLock() {
	const tails = new Map<string, Promise<unknown>>();
	return <T>(key: string, task: () => Promise<T>): Promise<T> => {
		const run = (tails.get(key) ?? Promise.resolve()).then(task);
		const tail = run.then(
			() => {},
			() => {},
		);
		tails.set(key, tail);
		void tail.then(() => {
			if (tails.get(key) === tail) tails.delete(key);
		});
		return run;
	};
}

/** Many at once, or one alone: the switch of a move must not happen under a write or a read. */
function createGate() {
	const active = new Set<Promise<unknown>>();
	let closed: Promise<void> | null = null;
	return {
		async shared<T>(task: () => Promise<T>): Promise<T> {
			while (closed) await closed;
			const run = task();
			active.add(run);
			try {
				return await run;
			} finally {
				active.delete(run);
			}
		},
		async exclusive<T>(task: () => Promise<T>): Promise<T> {
			while (closed) await closed;
			let open = () => {};
			closed = new Promise<void>((resolve) => {
				open = resolve;
			});
			try {
				await Promise.allSettled([...active]);
				return await task();
			} finally {
				closed = null;
				open();
			}
		},
	};
}

export function createRawStore(deps: RawStoreDeps): RawStore {
	const { db, keys, places } = deps;
	const write = deps.write ?? writeAll;
	const maxSessions = deps.cacheSessions ?? 16;
	const maxUuids = deps.cacheUuids ?? 200_000;
	const locked = keyedLock();
	const gate = createGate();
	/** The row ids of the sessions written last, oldest first; good while the session's `bytes` are the same. */
	const cache = new Map<
		string,
		{ projectId: string; bytes: number; uuids: Set<string> }
	>();
	let progress: MoveProgress | null = null;
	/** The move that runs: how to stop it, and when it has ended. */
	let running: { stop: AbortController; ended: Promise<void> } | null = null;

	const checked = (session: RawSession) => {
		if (
			!MemoryId.safeParse(session.id).success ||
			!MemoryId.safeParse(session.projectId).success
		)
			throw new NeoError("INVALID", "Not a memory session");
		return session;
	};
	const fileOf = (root: string, session: RawSession) =>
		join(root, session.projectId, `${session.id}.mem`);
	const rowOf = (id: string) =>
		db.select().from(memorySession).where(eq(memorySession.id, id)).get();

	const trim = () => {
		let total = 0;
		for (const entry of cache.values()) total += entry.uuids.size;
		for (const [id, entry] of cache) {
			if (cache.size <= maxSessions && total <= maxUuids) break;
			cache.delete(id);
			total -= entry.uuids.size;
		}
	};

	/** Writes `data` at `position` and drops what was behind it; a write that fails leaves the file at `position`. */
	async function writeAt(path: string, data: Buffer, position: number) {
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		const handle = await open(
			path,
			constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			if ((await handle.stat()).size > position)
				await handle.truncate(position);
			await write(handle, data, position);
			await handle.sync();
		} catch (error) {
			// a first write that failed leaves no file
			await (position === 0 ? rm(path) : handle.truncate(position)).catch(
				() => {},
			);
			throw error;
		} finally {
			await handle.close();
		}
	}

	async function openAll(
		key: Buffer,
		session: RawSession,
		content: Buffer,
		from: number,
		count: number,
	): Promise<MemoryRow[]> {
		const frames = framesOf(content);
		const rows: MemoryRow[] = [];
		let since = 0;
		for (
			let number = from;
			number <= Math.min(frames.length, from + count - 1);
			number++
		) {
			const frame = frames[number - 1] as Buffer;
			rows.push(unseal(key, session, number, frame));
			since += frame.length;
			if (since > BREATH) {
				since = 0;
				await breathe();
			}
		}
		return rows;
	}

	async function uuidsOf(
		place: RawPlace,
		session: RawSession,
		key: Buffer,
		file: string,
		bytes: number,
	): Promise<Set<string>> {
		const have = cache.get(session.id);
		cache.delete(session.id);
		const uuids =
			have && have.bytes === bytes
				? have.uuids
				: new Set(
						(
							await openAll(
								key,
								session,
								await places.io(place, () => readUpTo(file, bytes), bytes),
								1,
								Number.MAX_SAFE_INTEGER,
							)
						).map((row) => row.uuid),
					);
		cache.set(session.id, { projectId: session.projectId, bytes, uuids });
		trim();
		return uuids;
	}

	/** What goes wrong below (a full disk, a share that left, a file that does not open) becomes `MemoryLater`. */
	async function orLater<T>(what: string, task: () => Promise<T>): Promise<T> {
		try {
			return await task();
		} catch (error) {
			if (error instanceof MemoryLater || error instanceof MemoryStopped)
				throw error;
			// the code of the error only: a message may name a path
			deps.log?.(what, {
				code: (error as NodeJS.ErrnoException).code ?? "unknown",
			});
			throw new MemoryLater(300);
		}
	}

	async function appendNow(
		session: RawSession,
		rows: MemoryRow[],
		options: AppendOptions,
	) {
		const allowed = () => options.allowed?.() ?? true;
		const have = rowOf(session.id);
		if (!have || have.projectId !== session.projectId) throw new MemoryLater(5);
		if (!allowed()) throw new MemoryStopped();
		const place = places.state().at;
		const root = await places.root(place);
		// The other computers' parts of this session in the project: a row is in one of them only.
		const parts = db
			.select()
			.from(memorySession)
			.where(
				and(
					eq(memorySession.projectId, session.projectId),
					eq(memorySession.externalId, have.externalId),
				),
			)
			.all();
		// never a new key over stored rows: they would stay sealed with the lost one
		const key = parts.some((part) => part.rows > 0)
			? keys.get(session.projectId)
			: keys.ensure(session.projectId);
		if (!key) throw new MemoryLater(3600);
		const file = fileOf(root, session);
		const known = await uuidsOf(place, session, key, file, have.bytes);
		const elsewhere: Set<string>[] = [];
		for (const part of parts) {
			if (part.id === session.id || part.rows === 0) continue;
			const other = { id: part.id, projectId: session.projectId };
			elsewhere.push(
				await uuidsOf(place, other, key, fileOf(root, other), part.bytes),
			);
		}
		const batch = new Set<string>();
		const fresh = rows.filter((row) => {
			if (known.has(row.uuid) || batch.has(row.uuid)) return false;
			if (elsewhere.some((uuids) => uuids.has(row.uuid))) return false;
			batch.add(row.uuid);
			return true;
		});
		const result = { stored: fresh.length, known: rows.length - fresh.length };
		if (fresh.length === 0) return result;

		let position = have.bytes;
		let number = have.rows;
		const writing = [...fresh];
		if ((await places.io(place, () => sizeOf(file))) < position) {
			// The file lost its end (a restore with older files). The lost rows keep their numbers as placeholders, so no
			// address ever means another row.
			const frames = framesOf(
				await places.io(place, () => readUpTo(file, position), position),
			);
			position = frames.reduce((sum, frame) => sum + frame.length, 0);
			number = frames.length;
			for (let lost = have.rows; lost > frames.length; lost--)
				writing.unshift({
					uuid: `lost-${lost}`,
					at: have.lastAt,
					kind: "message",
					text: "[not recovered]",
				});
		}
		const sealed: Buffer[] = [];
		let since = 0;
		for (const row of writing) {
			const frame = seal(key, session, ++number, row);
			sealed.push(frame);
			since += frame.length;
			if (since > BREATH) {
				since = 0;
				await breathe();
			}
		}
		const data = Buffer.concat(sealed);
		if (await places.low(place, root)) throw new MemoryLater(600);
		await places.io(place, () => writeAt(file, data, position), data.length);

		const times = fresh.map((row) => row.at);
		const first = Math.min(...times);
		const last = Math.max(...times);
		const cut = () =>
			places
				.io(place, () => (position === 0 ? rm(file) : truncate(file, position)))
				.catch(() => {});
		// One step: nothing runs between the question whether it is still allowed and the count that makes the rows count.
		let outcome: "stored" | "stopped" | "gone";
		try {
			outcome = db.transaction(() => {
				if (!allowed()) return "stopped";
				const done = db
					.update(memorySession)
					.set({
						rows: number,
						bytes: position + data.length,
						startedAt:
							have.rows === 0 ? first : Math.min(have.startedAt, first),
						lastAt: have.rows === 0 ? last : Math.max(have.lastAt, last),
					})
					.where(
						and(
							eq(memorySession.id, session.id),
							eq(memorySession.bytes, have.bytes),
						),
					)
					.run();
				if (done.changes === 0) return "gone";
				options.onStored?.(fresh);
				deps.written?.count();
				return "stored";
			});
		} catch (error) {
			await cut();
			throw error;
		}
		if (outcome !== "stored") {
			await cut();
			throw outcome === "stopped" ? new MemoryStopped() : new MemoryLater(5);
		}
		deps.written?.note();
		for (const row of writing) known.add(row.uuid);
		const entry = cache.get(session.id);
		if (entry) entry.bytes = position + data.length;
		trim();
		return result;
	}

	// ---------------------------------------------------------------------------------------------------------- after a restore

	/** Puts the copy's file of a session where nothing has its name; false when the copy has none. */
	async function putFile(
		place: RawPlace,
		root: string,
		session: RawSession,
		copy: string,
	): Promise<boolean> {
		const file = fileOf(root, session);
		const isThere = () =>
			places.io(place, async () =>
				Boolean(await stat(file).catch(ignoreMissing)),
			);
		if (await isThere()) return true;
		const data = await readFile(fileOf(copy, session)).catch(ignoreMissing);
		if (!data) return false;
		if (await places.low(place, root)) throw new MemoryLater(600);
		// written beside its name first: a file that is cut off must not count as one that is there
		const part = `${file}.part`;
		await places.io(place, () => writeAt(part, data, 0), data.length);
		if (await isThere())
			await places.io(place, () => rm(part, { force: true }));
		else await places.io(place, () => rename(part, file));
		return true;
	}

	async function takeBackNow(
		session: RawSession,
		copy: string | null,
	): Promise<"there" | "missing"> {
		const have = rowOf(session.id);
		if (!have || have.projectId !== session.projectId) return "there";
		const place = places.state().at;
		const root = await places.root(place);
		const file = fileOf(root, session);
		const sizeThere = () =>
			places.io(
				place,
				async () => (await stat(file).catch(ignoreMissing))?.size,
			);
		let size = await sizeThere();
		if (size === undefined) {
			if (!copy || !(await putFile(place, root, session, copy)))
				return "missing";
			size = (await sizeThere()) ?? 0;
		}
		cache.delete(session.id);
		const key = keys.get(session.projectId);
		if (size === have.bytes || !key) return "there";
		const length = size;
		const content = await places.io(
			place,
			() => readUpTo(file, length),
			length,
		);
		// the rows the file holds for certain: whole frames that open at their number
		const times: number[] = [];
		let count = 0;
		let end = 0;
		let since = 0;
		for (const frame of framesOf(content)) {
			try {
				const { at } = unseal(key, session, count + 1, frame);
				if (count >= have.rows) times.push(at);
			} catch {
				break;
			}
			count++;
			end += frame.length;
			since += frame.length;
			if (since > BREATH) {
				since = 0;
				await breathe();
			}
		}
		// fewer than the database says: the file is left as it is
		if (count >= have.rows && (count !== have.rows || end !== have.bytes))
			db.update(memorySession)
				.set({
					rows: count,
					bytes: end,
					startedAt: times.reduce((a, b) => Math.min(a, b), have.startedAt),
					lastAt: times.reduce((a, b) => Math.max(a, b), have.lastAt),
				})
				.where(eq(memorySession.id, session.id))
				.run();
		return "there";
	}

	// ----------------------------------------------------------------------------------------------------------------- moving

	/** A place and its folder. */
	interface At {
		place: RawPlace;
		root: string;
	}
	const at = async (place: RawPlace, create = false): Promise<At> => ({
		place,
		root: await places.root(place, { create }),
	});

	async function copy(
		session: RawSession,
		bytes: number,
		source: At,
		target: At,
	) {
		if (bytes === 0) return;
		const data = await places.io(
			source.place,
			() => readUpTo(fileOf(source.root, session), bytes),
			bytes,
		);
		const path = fileOf(target.root, session);
		const there = () =>
			places.io(
				target.place,
				() => readUpTo(path, data.length + 1),
				data.length,
			);
		const found = await there();
		if (found.equals(data)) return;
		// a shorter start of the same is an earlier copy; anything else is not neod's to write over
		if (!data.subarray(0, found.length).equals(found)) {
			const taken = (name: string) =>
				places.io(target.place, async () =>
					Boolean(await stat(name).catch(ignoreMissing)),
				);
			let aside = `${path}.kept`;
			for (let n = 2; await taken(aside); n++) aside = `${path}.kept-${n}`;
			await places.io(target.place, () => rename(path, aside));
		}
		const part = `${path}.part`;
		try {
			await places.io(target.place, () => writeAt(part, data, 0), data.length);
			await places.io(target.place, () => rename(part, path));
		} catch (error) {
			await places
				.io(target.place, () => rm(part, { force: true }))
				.catch(() => {});
			throw error;
		}
		if (!(await there()).equals(data)) throw new MemoryLater(300);
	}

	const allSessions = () =>
		db
			.select({
				id: memorySession.id,
				projectId: memorySession.projectId,
				bytes: memorySession.bytes,
			})
			.from(memorySession)
			.all();

	/** Whether the old file of a session is in the new place as far as it counts: then it is a copy that was checked. */
	async function isCopied(
		old: At,
		now: At,
		file: string,
		session: RawSession & { bytes: number },
	): Promise<boolean> {
		if (session.bytes === 0) return false;
		const was = await places.io(
			old.place,
			() => readUpTo(file, session.bytes),
			session.bytes,
		);
		const is = await places.io(
			now.place,
			() => readUpTo(fileOf(now.root, session), was.length),
			was.length,
		);
		return is.equals(was);
	}

	/** The files below a folder and their size; neod's mark at the top is not one of them. */
	async function count(place: RawPlace, dir: string, top: boolean) {
		const left = { files: 0, bytes: 0 };
		const entries =
			(await places.io(place, () =>
				readdir(dir, { withFileTypes: true }).catch(ignoreMissing),
			)) ?? [];
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				const below = await count(place, path, false);
				left.files += below.files;
				left.bytes += below.bytes;
			} else if (!(top && entry.name === RAW_MARKER)) {
				left.files++;
				left.bytes += (await places.io(place, () => lstat(path))).size;
			}
		}
		return left;
	}

	/**
	 * Removes from the place a move came from what neod knows: files it has copied and checked, its own half files, what was
	 * deleted. Folders go when they are empty; everything else stays and is counted. It stays recorded until that is done.
	 */
	async function cleanLeftover(): Promise<MoveLeft> {
		const { leftover, at: current } = places.state();
		if (!leftover) return NOTHING_LEFT;
		const old = await at(leftover);
		const now = await at(current);
		const io = <T>(task: () => Promise<T>) => places.io(leftover, task);
		let left = NOTHING_LEFT;
		if (old.root !== now.root) {
			const known = new Map(allSessions().map((s) => [s.id, s]));
			const deleted = deps.deleted?.();
			const folders =
				(await io(() =>
					readdir(old.root, { withFileTypes: true }).catch(ignoreMissing),
				)) ?? [];
			for (const folder of folders) {
				if (!folder.isDirectory() || !MemoryId.safeParse(folder.name).success)
					continue;
				const dir = join(old.root, folder.name);
				if (deleted?.projects.has(folder.name)) {
					await io(() => rm(dir, { recursive: true, force: true }));
					continue;
				}
				for (const name of await io(() => readdir(dir))) {
					const [, id, rest] = /^([^.]+)\.mem(\..+)?$/.exec(name) ?? [];
					if (!id) continue;
					const file = join(dir, name);
					const session = known.get(id);
					const mine = session?.projectId === folder.name ? session : null;
					if (
						deleted?.sessions.has(id) ||
						(mine && rest === ".part") ||
						(mine && !rest && (await isCopied(old, now, file, mine)))
					)
						await io(() => rm(file, { force: true }));
				}
				await io(() => rmdir(dir)).catch(() => {});
			}
			left = await count(leftover, old.root, true);
			// the mark stays beside what stays: the folder is still the one neod used
			if (leftover.location === "nas" && left.files === 0)
				await io(() => rm(join(old.root, RAW_MARKER), { force: true }));
		}
		const state = places.state();
		places.save({ at: state.at, moving: state.moving });
		await places.release();
		return left;
	}

	function noteLeft(left: MoveLeft) {
		if (left.files === 0) {
			db.delete(setting).where(eq(setting.key, LEFT_KEY)).run();
			return;
		}
		const updatedAt = Date.now();
		db.insert(setting)
			.values({ key: LEFT_KEY, value: left, updatedAt })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: left, updatedAt },
			})
			.run();
	}

	/** Null: the old place could not be cleaned now. `note`: what stays there is told (not after a move that was called off). */
	const cleanQuietly = (note = true) =>
		orLater("memory: old files could not be removed yet", async () => {
			const cleaned = places.state().leftover !== undefined;
			const left = await cleanLeftover();
			if (cleaned && note) noteLeft(left);
			return left;
		}).catch(() => null);

	/** Ends a move that does not run: the place it went to is cleaned like a place moved from. */
	async function callOff() {
		const { at, moving } = places.state();
		if (!moving) return;
		places.save({ at, leftover: moving });
		await cleanQuietly(false);
	}

	async function move(
		target: MemoryLocation,
		onProgress: ((progress: MoveProgress) => void) | undefined,
		signal: AbortSignal,
	): Promise<MoveLeft> {
		const goOn = () => {
			if (signal.aborted) throw new MoveStopped();
		};
		await cleanQuietly();
		const before = places.state();
		if (before.at.location === target) {
			// the move is called off: what it had copied goes
			await callOff();
			return NOTHING_LEFT;
		}
		const to: RawPlace =
			before.moving?.location === target
				? before.moving
				: places.target(target);
		// old files still wait to be removed from another share: they are not forgotten, and only one share can be bound
		const { leftover } = before;
		if (leftover?.location === "nas" && !samePlace(leftover, to))
			throw new MemoryLater(300);
		const source = await at(before.at);
		noteLeft(NOTHING_LEFT);
		places.save({ at: before.at, moving: to });
		const dest = await at(to, true);
		const sessions = allSessions();
		const totalBytes = sessions.reduce((sum, s) => sum + s.bytes, 0);
		progress = { to: target, doneBytes: 0, totalBytes };
		const copied = new Map<string, number>();
		for (const session of sessions) {
			goOn();
			await locked(session.projectId, async () => {
				const bytes = rowOf(session.id)?.bytes;
				if (bytes === undefined) return;
				await copy(session, bytes, source, dest);
				copied.set(session.id, bytes);
			});
			progress.doneBytes += session.bytes;
			onProgress?.({ ...progress });
		}
		goOn();
		await gate.exclusive(async () => {
			// what arrived since
			for (const session of allSessions())
				if (copied.get(session.id) !== session.bytes)
					await copy(session, session.bytes, source, dest);
			places.save({ at: to, leftover: before.at });
		});
		return (await cleanQuietly()) ?? NOTHING_LEFT;
	}

	const moveTo: RawStore["moveTo"] = async (target, onProgress, signal) => {
		if (running)
			throw new NeoError("CONFLICT", "The conversations are being moved");
		if (deps.holdMoves?.()) throw new MemoryLater(60);
		const stop = new AbortController();
		let done = () => {};
		running = {
			stop,
			ended: new Promise<void>((resolve) => {
				done = resolve;
			}),
		};
		try {
			return await move(
				target,
				onProgress,
				signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
			).catch((error) => {
				// "no NAS share is set up" is the owner's to hear
				if (error instanceof NeoError || error instanceof MoveStopped)
					throw error;
				return orLater("memory: the move did not finish", () =>
					Promise.reject(error),
				);
			});
		} finally {
			running = null;
			progress = null;
			done();
		}
	};

	const stopMove: RawStore["stopMove"] = async () => {
		// not while a move is between its last copy and the switch: then it is done, and there is nothing to call off
		if (running) {
			running.stop.abort();
			await running.ended;
		}
		await callOff();
	};

	// ----------------------------------------------------------------------------------------------------------------- remove

	/**
	 * Removes files at every place that may hold them. `whole` projects lose their folder, the others the listed files.
	 * Returns `remove`, to be called with the project held, and whether a place was missed so far.
	 */
	function remover() {
		let missed = false;
		const miss = () => {
			missed = true;
		};
		/** Each place's folder, once; null: it could not be reached. */
		const found = new Map<string, At | null>();
		/**
		 * The folders that may hold files now. Asked for while the project is held: a move that began meanwhile has either
		 * copied already (and its target is among them) or finds the files gone.
		 */
		const roots = async () => {
			const state = places.state();
			const list: At[] = [];
			for (const place of [state.at, state.moving, state.leftover]) {
				if (!place) continue;
				const id = JSON.stringify(place);
				if (!found.has(id)) found.set(id, await at(place).catch(() => null));
				const reached = found.get(id);
				if (reached) list.push(reached);
				else miss();
			}
			return list;
		};
		return {
			missed: () => missed,
			async session(session: RawSession) {
				cache.delete(session.id);
				for (const { place, root } of await roots()) {
					const dir = join(root, session.projectId);
					const own = `${session.id}.mem`;
					// with the half files and the versions a move set aside
					const names = await places
						.io(place, () => readdir(dir).catch(ignoreMissing))
						.catch(miss);
					for (const name of names ?? [])
						if (name === own || name.startsWith(`${own}.`))
							await places
								.io(place, () => rm(join(dir, name), { force: true }))
								.catch(miss);
					await places.io(place, () => rmdir(dir)).catch(() => {});
				}
			},
			async project(projectId: string) {
				for (const [id, entry] of cache)
					if (entry.projectId === projectId) cache.delete(id);
				for (const { place, root } of await roots())
					await places
						.io(place, () =>
							rm(join(root, projectId), { recursive: true, force: true }),
						)
						.catch(miss);
			},
		};
	}

	async function purge(projects: string[], sessions: RawSession[]) {
		for (const session of sessions) checked(session);
		for (const projectId of projects) checked({ id: "x", projectId });
		const remove = remover();
		for (const session of sessions)
			await locked(session.projectId, () =>
				gate.shared(() => remove.session(session)),
			);
		for (const projectId of projects)
			await locked(projectId, () =>
				gate.shared(async () => {
					await remove.project(projectId);
					keys.remove(projectId);
				}),
			);
		if (remove.missed()) throw new MemoryLater(300);
	}

	const erase: RawStore["erase"] = async (
		projectId,
		sessions,
		rows,
		options = {},
	) => {
		checked({ id: "x", projectId });
		const list = sessions?.map((id) => checked({ id, projectId }));
		const remove = remover();
		await locked(projectId, () =>
			gate.shared(async () => {
				for (const session of list ?? []) await remove.session(session);
				if (!list) await remove.project(projectId);
				const going = new Set(sessions);
				const left =
					list !== undefined &&
					db
						.select({ id: memorySession.id, rows: memorySession.rows })
						.from(memorySession)
						.where(eq(memorySession.projectId, projectId))
						.all()
						.some((row) => row.rows > 0 && !going.has(row.id));
				if (!left) {
					if (options.folder && list) await remove.project(projectId);
					keys.remove(projectId);
				}
				rows();
			}),
		);
		if (remove.missed()) throw new MemoryLater(300);
	};

	return {
		append: async (session, rows, options = {}) => {
			checked(session);
			return locked(session.projectId, () =>
				gate.shared(() =>
					orLater("memory: rows could not be stored", () =>
						appendNow(session, rows, options),
					),
				),
			);
		},
		read: async (session, from, count) => {
			checked(session);
			return gate.shared(() =>
				orLater("memory: rows could not be read", async () => {
					const have = rowOf(session.id);
					if (!have || from < 1 || from > have.rows) return [];
					const key = keys.get(session.projectId);
					if (!key) throw new MemoryLater(3600);
					const place = places.state().at;
					const file = fileOf(await places.root(place), session);
					const content = await places.io(
						place,
						() => readUpTo(file, have.bytes),
						have.bytes,
					);
					return openAll(key, session, content, from, count);
				}),
			);
		},
		takeBack: async (session, copy) => {
			checked(session);
			return locked(session.projectId, () =>
				gate.shared(() =>
					orLater("memory: a conversation could not be taken back", () =>
						takeBackNow(session, copy),
					),
				),
			);
		},
		putBackUnknown: async (session, copy) => {
			checked(session);
			await locked(session.projectId, () =>
				gate.shared(() =>
					orLater("memory: a file could not be taken back", async () => {
						const place = places.state().at;
						const root = await places.root(place);
						await putFile(place, root, session, copy);
					}),
				),
			);
		},
		removeSession: (session) => purge([], [session]),
		removeProject: (project) => purge([project], []),
		purge,
		erase,
		moveTo,
		stopMove,
		async resume() {
			const state = places.state();
			if (state.moving) await moveTo(state.moving.location);
			else if (state.leftover) await cleanQuietly();
		},
		moveProgress: () => (progress ? { ...progress } : null),
	};
}

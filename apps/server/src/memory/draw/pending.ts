import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { MemoryDelete, MemoryRow, MemoryViewRow } from "@neo/shared";
import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { memoryPending, memoryPendingSeen, setting } from "../../db/schema.js";
import { MemoryLater } from "../errors.js";
import { monthsBefore } from "../keep.js";
import type { FactKeys } from "../keys.js";

// The rows of "Only facts" sessions while they wait for their facts: one sealed file per session in `<memory>-pending`, a
// folder that no backup, index, export or search reads. After drawing only the rows' ids stay, so that a second delivery is
// known. The text is never in the database, in a log or in an error.

const SEEN_MS = 30 * 86_400_000;
/** Above this, computers are told to wait. */
const PENDING_MAX_BYTES = 512 * 1024 * 1024;
const NONCE = 12;
const TAG = 16;
const LOST_KEY = "memory.draw.lost";

export type PendingSession = typeof memoryPending.$inferSelect;

export interface Pending {
	/** Takes rows of a session in. Throws `MemoryLater` when they cannot be kept. */
	append(
		key: {
			project: string;
			device: string;
			external: string;
			interactive: boolean;
		},
		rows: MemoryRow[],
	): Promise<{ stored: number; known: number }>;
	/** The sessions with rows that wait. */
	list(): PendingSession[];
	/** Their rows, numbered from 1. Throws when they cannot be read (the key is gone, the file damaged). */
	read(id: string): Promise<MemoryViewRow[]>;
	/**
	 * The first `count` rows are drawn: `store` runs in one transaction with that, then they leave the file. Rows that came
	 * in meanwhile stay.
	 */
	finish(id: string, count: number, store: () => void): Promise<void>;
	/** Removes what waits. `lost`: it went without facts, and is counted. */
	drop(ids: string[], why: "drawn" | "lost" | "deleted"): Promise<void>;
	/** Removes files without rows and ids that are old. At the start and on every round. */
	sweep(): Promise<void>;
	removeFor(what: MemoryDelete | { forget: string }): Promise<void>;
	/** How many sessions went without facts so far. */
	lost(): number;
	/** How many of a project did since the owner last said they had seen it, and when the last one did. */
	lostOf(project: string): { sessions: number; at: number } | null;
	understood(project: string): void;
}

export interface PendingDeps {
	db: Db;
	/** The fact keys. */
	keys: FactKeys;
	dir: string;
	clock: () => number;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	/** Writes a whole new file; for tests. */
	write?: (path: string, data: Buffer) => Promise<void>;
}

async function writeSynced(path: string, data: Buffer) {
	const file = await open(path, "w", 0o600);
	try {
		await file.writeFile(data);
		await file.sync();
	} finally {
		await file.close();
	}
}

const code = (error: unknown) =>
	(error as NodeJS.ErrnoException).code ?? "unknown";

const Lost = z.object({
	v: z.literal(1),
	count: z.number().int().nonnegative(),
	/** By project, until the owner has seen it. */
	projects: z
		.record(z.string(), z.object({ sessions: z.number(), at: z.number() }))
		.default({}),
});
type Lost = z.infer<typeof Lost>;

export function createPending(deps: PendingDeps): Pending {
	const { db, keys, dir, clock, log } = deps;
	const write = deps.write ?? writeSynced;
	/** One change of the files at a time. */
	let tail: Promise<unknown> = Promise.resolve();
	const alone = <T>(task: () => Promise<T>): Promise<T> => {
		const run = tail.then(task);
		tail = run.catch(() => {});
		return run;
	};

	const pathOf = (s: { projectId: string; id: string }) =>
		join(dir, s.projectId, s.id);
	const rowOf = (id: string) =>
		db.select().from(memoryPending).where(eq(memoryPending.id, id)).get();

	async function contentOf(s: PendingSession): Promise<MemoryRow[]> {
		const key = keys.get(s.projectId);
		if (!key) throw new Error("no key");
		const sealed = await readFile(pathOf(s));
		const decipher = createDecipheriv(
			"aes-256-gcm",
			key,
			sealed.subarray(0, NONCE),
		);
		decipher.setAAD(Buffer.from(s.id));
		decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
		const packed = Buffer.concat([
			decipher.update(sealed.subarray(NONCE, sealed.length - TAG)),
			decipher.final(),
		]);
		return JSON.parse(zstdDecompressSync(packed).toString("utf8"));
	}

	/** Writes the file beside and renames it; returns its size. */
	async function save(
		s: { projectId: string; id: string },
		rows: MemoryRow[],
	): Promise<number> {
		const key = keys.ensure(s.projectId);
		const nonce = randomBytes(NONCE);
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		cipher.setAAD(Buffer.from(s.id));
		const sealed = Buffer.concat([
			nonce,
			cipher.update(zstdCompressSync(Buffer.from(JSON.stringify(rows)))),
			cipher.final(),
			cipher.getAuthTag(),
		]);
		const path = pathOf(s);
		const next = `${path}.next`;
		try {
			await mkdir(join(dir, s.projectId), { recursive: true, mode: 0o700 });
			await write(next, sealed);
			await rename(next, path);
		} catch (error) {
			await rm(next, { force: true });
			log?.("memory: waiting rows could not be written", { code: code(error) });
			throw new MemoryLater(300);
		}
		return sealed.length;
	}

	function readLost(): Lost {
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, LOST_KEY))
			.get();
		const read = Lost.safeParse(row?.value);
		return read.success ? read.data : { v: 1, count: 0, projects: {} };
	}
	function saveLost(value: Lost) {
		db.insert(setting)
			.values({ key: LOST_KEY, value, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: clock() },
			})
			.run();
	}
	function countLost(project: string) {
		const have = readLost();
		const of = have.projects[project];
		have.projects[project] = { sessions: (of?.sessions ?? 0) + 1, at: clock() };
		saveLost({ ...have, count: have.count + 1 });
	}
	/** Forgets what was noted for these projects; all of them for null. */
	function unnote(project: string | null) {
		const have = readLost();
		if (project === null) saveLost({ ...have, projects: {} });
		else if (have.projects[project]) {
			delete have.projects[project];
			saveLost(have);
		}
	}
	const lost = () => readLost().count;

	const emptied = (id: string) =>
		void db
			.update(memoryPending)
			.set({ rows: 0, bytes: 0, attempts: 0, nextAt: null })
			.where(eq(memoryPending.id, id))
			.run();

	async function discard(id: string, why: "drawn" | "lost" | "deleted") {
		const s = rowOf(id);
		if (!s) return;
		if (s.rows > 0 && why === "lost") countLost(s.projectId);
		// the file first: a crash leaves a row whose file is gone, which the sweep clears
		await rm(pathOf(s), { force: true });
		if (why === "deleted")
			db.delete(memoryPending).where(eq(memoryPending.id, id)).run();
		else emptied(id);
	}

	const listWaiting = () =>
		db.select().from(memoryPending).where(gt(memoryPending.rows, 0)).all();

	return {
		append(key, rows) {
			return alone(async () => {
				const have = db
					.select()
					.from(memoryPending)
					.where(
						and(
							eq(memoryPending.projectId, key.project),
							eq(memoryPending.externalId, key.external),
							eq(memoryPending.deviceId, key.device),
						),
					)
					.get();
				const id = have?.id ?? randomUUID();
				const seen = new Set(
					db
						.select({ uuid: memoryPendingSeen.uuid })
						.from(memoryPendingSeen)
						.where(eq(memoryPendingSeen.pendingId, id))
						.all()
						.map((r) => r.uuid),
				);
				const fresh: MemoryRow[] = [];
				for (const row of rows)
					if (!seen.has(row.uuid)) {
						seen.add(row.uuid);
						fresh.push(row);
					}
				const known = rows.length - fresh.length;
				const interactive = (have?.interactive ?? true) && key.interactive;
				if (fresh.length === 0) {
					if (have)
						db.update(memoryPending)
							.set({ interactive })
							.where(eq(memoryPending.id, id))
							.run();
					return { stored: 0, known };
				}
				const total = db
					.select({
						bytes: sql<number>`coalesce(sum(${memoryPending.bytes}), 0)`,
					})
					.from(memoryPending)
					.get();
				if ((total?.bytes ?? 0) > PENDING_MAX_BYTES) throw new MemoryLater(600);
				const waits = !!have && have.rows > 0;
				let before: MemoryRow[] = [];
				if (waits)
					try {
						before = await contentOf(have);
					} catch {
						log?.("memory: waiting rows cannot be read", { id });
						countLost(key.project);
					}
				const next = [...before, ...fresh];
				const session = { id, projectId: key.project };
				const bytes = await save(session, next);
				const now = clock();
				const values = {
					interactive,
					rows: next.length,
					bytes,
					firstAt: waits ? have.firstAt : now,
					lastAt: now,
					attempts: waits ? have.attempts : 0,
					nextAt: waits ? have.nextAt : null,
				};
				db.transaction(() => {
					db.insert(memoryPending)
						.values({
							...session,
							deviceId: key.device,
							externalId: key.external,
							...values,
						})
						.onConflictDoUpdate({ target: memoryPending.id, set: values })
						.run();
					for (const row of fresh)
						db.insert(memoryPendingSeen)
							.values({ pendingId: id, uuid: row.uuid })
							.run();
				});
				return { stored: fresh.length, known };
			});
		},

		list: listWaiting,

		async read(id) {
			const s = rowOf(id);
			if (!s || s.rows === 0) return [];
			const rows = await contentOf(s);
			return rows.map((row, i) => ({ ...row, number: i + 1 }));
		},

		finish(id, count, store) {
			return alone(async () => {
				const s = rowOf(id);
				// dropped while it was drawn: nothing of it is stored
				if (!s || s.rows === 0) return;
				const left = Math.max(0, s.rows - count);
				db.transaction(() => {
					store();
					if (left === 0) emptied(id);
					else
						db.update(memoryPending)
							.set({ rows: left, attempts: 0, nextAt: null })
							.where(eq(memoryPending.id, id))
							.run();
				});
				if (left === 0) {
					await rm(pathOf(s), { force: true });
					return;
				}
				// a crash before this draws the first rows once more; the same facts are known then
				const bytes = await save(s, (await contentOf(s)).slice(count));
				db.update(memoryPending)
					.set({ bytes })
					.where(eq(memoryPending.id, id))
					.run();
			});
		},

		drop(ids, why) {
			return alone(async () => {
				for (const id of ids) await discard(id, why);
			});
		},

		sweep() {
			return alone(async () => {
				const waiting = new Map(listWaiting().map((s) => [s.id, s]));
				const projects = await readdir(dir).catch(() => [] as string[]);
				const found = new Set<string>();
				for (const project of projects) {
					const names = await readdir(join(dir, project)).catch(
						() => [] as string[],
					);
					for (const name of names)
						if (waiting.get(name)?.projectId === project) found.add(name);
						else
							await rm(join(dir, project, name), {
								recursive: true,
								force: true,
							});
					if (!names.some((name) => found.has(name)))
						await rm(join(dir, project), { recursive: true, force: true });
				}
				for (const id of waiting.keys()) if (!found.has(id)) emptied(id);
				db.delete(memoryPending)
					.where(
						and(
							eq(memoryPending.rows, 0),
							lt(memoryPending.lastAt, clock() - SEEN_MS),
						),
					)
					.run();
			});
		},

		removeFor(what) {
			const where =
				"forget" in what
					? eq(memoryPending.projectId, what.forget)
					: what.by === "project"
						? and(
								eq(memoryPending.projectId, what.project),
								what.devices && inArray(memoryPending.deviceId, what.devices),
							)
						: what.by === "device"
							? eq(memoryPending.deviceId, what.device)
							: what.by === "age"
								? lt(memoryPending.lastAt, monthsBefore(clock(), what.months))
								: undefined;
			const remove = () =>
				db.delete(memoryPending).where(where).returning().all();
			// the rows go now, not when the files are free: a drawing that is under way finds nothing and stores nothing
			const going = remove();
			if ("forget" in what) unnote(what.forget);
			else if (what.by === "project" && !what.devices) unnote(what.project);
			else if (what.by === "everything") unnote(null);
			return alone(async () => {
				// again: an append that was under way may have put one back
				for (const s of [...going, ...remove()])
					await rm(pathOf(s), { force: true });
			});
		},

		lost,
		lostOf: (project) => readLost().projects[project] ?? null,
		understood: unnote,
	};
}

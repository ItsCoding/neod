import { setImmediate as breathe } from "node:timers/promises";
import {
	type MemoryDelete,
	type MemoryDeleteSize,
	NeoError,
} from "@neo/shared";
import { and, eq, gt, inArray, lt, type SQL } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { memoryAnswer, memoryProject, memorySession } from "../db/schema.js";
import type { Activity } from "./activity/store.js";
import type { Decision, DecisionLog } from "./decisions.js";
import { MemoryLater } from "./errors.js";
import { monthsBefore } from "./keep.js";
import type { RawSession, RawStore } from "./raw-store.js";

// Deleting for good. Every deletion is noted first, in the list of decisions (ids only), all of it before anything goes: what
// was noted goes, if not now then at the next round or start (and again after a restore). Then, in small steps: whatever
// listens (the search index), the files, the key when a project has nothing left, the rows. Deleting conversations keeps the
// project and its answers; only `forget` removes those. Nothing here reads or logs a conversation.

/** How many sessions go in one step. */
const STEP = 25;

/** What is about to be deleted: sessions, and projects that go as a whole. */
export interface Removing {
	projects: string[];
	sessions: RawSession[];
}

export type RemovalListener = (going: Removing) => Promise<void> | void;

export interface Removal {
	/** How much a `MemoryDelete` would delete. */
	size(what: MemoryDelete): MemoryDeleteSize;
	/** Deletes it and returns how much that was. Throws `NeoError` UNAVAILABLE when it cannot be noted. */
	delete(what: MemoryDelete): Promise<MemoryDeleteSize>;
	/** The token sums of folders answered No. */
	counts(): Promise<void>;
	/** The conversations that ended before `before` (ms). */
	sizeBefore(before: number): MemoryDeleteSize;
	deleteBefore(before: number): Promise<MemoryDeleteSize>;
	/** The whole project: its name, answers, grants, conversations, files and key. */
	forget(projectId: string): Promise<void>;
	/** Goes on with what was noted and did not happen: an interrupted deletion, files left on a share. */
	finish(): Promise<void>;
	/** Files of a deletion may still be there: `finish` tries them again. */
	filesLeft(): void;
	/** Deletions asked for from now on wait for this (the files of the start). It must not reject. */
	after(work: Promise<unknown>): void;
	/**
	 * Called before the files and rows go, and again for noted deletions after a restart, so it must not mind what it does
	 * not know. When it throws, nothing more is deleted now.
	 */
	onRemove(listener: RemovalListener): () => void;
	/** Tells the listeners of rows that go without a deletion here (a restore takes them out), before they do. */
	tell(going: Removing): Promise<void>;
}

export function createRemoval(deps: {
	db: Db;
	raw: Pick<RawStore, "erase" | "purge">;
	decisions: Pick<DecisionLog, "record" | "read">;
	clock: () => number;
	/** What computers reported about their work: it goes with the same words as the conversations, but for an age. */
	activity?: Pick<Activity, "remove" | "removeCounts">;
}): Removal {
	const { db, raw, decisions, clock } = deps;
	const listeners = new Set<RemovalListener>();
	let missed = false;
	/** Listeners have not yet heard of what was noted before this process. */
	let untold = true;
	/** One deletion at a time. */
	let tail: Promise<unknown> = Promise.resolve();
	const alone = <T>(task: () => Promise<T>): Promise<T> => {
		const run = tail.then(task);
		tail = run.catch(() => {});
		return run;
	};

	const found = (where: SQL | undefined) =>
		db
			.select({
				id: memorySession.id,
				projectId: memorySession.projectId,
				rows: memorySession.rows,
				bytes: memorySession.bytes,
			})
			.from(memorySession)
			.where(where)
			.all();
	type Found = ReturnType<typeof found>;
	const sizeOf = (list: Found): MemoryDeleteSize => ({
		sessions: list.filter((s) => s.rows > 0).length,
		bytes: list.reduce((sum, s) => sum + s.bytes, 0),
	});

	const endedBefore = (before: number) => lt(memorySession.lastAt, before);
	function matching(what: MemoryDelete): Found {
		switch (what.by) {
			case "project":
				return found(
					and(
						eq(memorySession.projectId, what.project),
						what.devices && inArray(memorySession.deviceId, what.devices),
					),
				);
			case "device":
				return found(eq(memorySession.deviceId, what.device));
			case "age":
				return found(endedBefore(monthsBefore(clock(), what.months)));
			case "everything":
				return found(undefined);
		}
	}

	function note(list: Decision[]) {
		if (list.length > 0 && !decisions.record(...list))
			throw new NeoError(
				"UNAVAILABLE",
				"This cannot be noted down, so nothing was deleted",
			);
	}

	async function tell(going: Removing) {
		for (const listener of listeners) await listener(going);
	}

	/** Runs an erase; files on a place that is away stay noted for later. */
	async function erase(
		projectId: string,
		sessions: string[] | null,
		rows: () => void,
		options?: { folder?: boolean },
	) {
		try {
			await raw.erase(projectId, sessions, rows, options);
		} catch (error) {
			if (!(error instanceof MemoryLater)) throw error;
			missed = true;
		}
	}

	/** "Keep or delete?" is moot for a computer with nothing left in the project. */
	function answerWhatIsGone() {
		for (const entry of db
			.select()
			.from(memoryAnswer)
			.where(eq(memoryAnswer.keepPending, true))
			.all()) {
			const where = and(
				eq(memoryAnswer.projectId, entry.projectId),
				eq(memoryAnswer.deviceId, entry.deviceId),
			);
			const left = db
				.select({ id: memorySession.id })
				.from(memorySession)
				.where(
					and(
						eq(memorySession.projectId, entry.projectId),
						eq(memorySession.deviceId, entry.deviceId),
						gt(memorySession.rows, 0),
					),
				)
				.limit(1)
				.get();
			if (!left)
				db.update(memoryAnswer).set({ keepPending: false }).where(where).run();
		}
	}

	/** The write-ahead log holds old pages: they are written into the database, zeroed there, and the log is emptied. */
	const checkpoint = () => db.$client.pragma("wal_checkpoint(TRUNCATE)");

	/** The projects whose data goes as a whole: their folders go too, with whatever is in them. */
	function wholeFolders(what: MemoryDelete): Set<string> {
		if (what.by === "everything")
			return new Set(
				db
					.select({ id: memoryProject.id })
					.from(memoryProject)
					.all()
					.map((p) => p.id),
			);
		if (what.by === "project" && !what.devices && projectOf(what.project))
			return new Set([what.project]);
		return new Set();
	}

	/** The sessions, already noted, project by project in steps. */
	async function remove(list: Found, whole = new Set<string>()) {
		const projects = new Map<string, RawSession[]>();
		for (const { id, projectId } of list) {
			const of = projects.get(projectId) ?? [];
			of.push({ id, projectId });
			projects.set(projectId, of);
		}
		for (const [projectId, sessions] of projects)
			for (let from = 0; from < sessions.length; from += STEP) {
				const step = sessions.slice(from, from + STEP);
				const ids = step.map((s) => s.id);
				await tell({ projects: [], sessions: step });
				await erase(
					projectId,
					ids,
					() => {
						db.delete(memorySession)
							.where(inArray(memorySession.id, ids))
							.run();
					},
					{ folder: whole.has(projectId) },
				);
				await breathe();
			}
		for (const projectId of whole)
			if (!projects.has(projectId))
				await erase(projectId, [], () => {}, { folder: true });
		answerWhatIsGone();
		checkpoint();
		// all of a project: also what of it a listener holds and the database does not know
		if (whole.size) await tell({ projects: [...whole], sessions: [] });
	}

	async function deleteFound(list: Found, whole?: Set<string>, facts?: "kept") {
		note(
			list.map((s) => ({
				kind: "session",
				project: s.projectId,
				id: s.id,
				at: clock(),
				facts,
			})),
		);
		await remove(list, whole);
		return sizeOf(list);
	}

	const projectOf = (id: string) =>
		db.select().from(memoryProject).where(eq(memoryProject.id, id)).get();

	/** The whole project, already noted. */
	async function drop(projectId: string) {
		await tell({
			projects: [projectId],
			sessions: found(eq(memorySession.projectId, projectId)).map((s) => ({
				id: s.id,
				projectId,
			})),
		});
		await erase(projectId, null, () => {
			db.delete(memoryProject).where(eq(memoryProject.id, projectId)).run();
		});
		checkpoint();
		// once more: rows that arrived between the first telling and the project's end
		await tell({ projects: [projectId], sessions: [] });
	}

	async function finishNow() {
		const projects = new Set<string>();
		/** Session id to its project. */
		const sessions = new Map<string, string>();
		for (const d of decisions.read().decisions) {
			if (d.kind === "project") projects.add(d.id);
			else if (d.kind === "session") sessions.set(d.id, d.project);
		}
		if (projects.size === 0 && sessions.size === 0) return;
		for (const id of projects) if (projectOf(id)) await drop(id);
		const present = found(undefined).filter((s) => sessions.has(s.id));
		if (present.length > 0) await remove(present);
		const gone = [...sessions].map(([id, projectId]) => ({ id, projectId }));
		if (untold) {
			await tell({ projects: [...projects], sessions: gone });
			// a key stays when a deletion was cut off between the rows and it
			for (const id of new Set(sessions.values()))
				if (projectOf(id)) await erase(id, [], () => {});
			untold = false;
		}
		if (missed) {
			try {
				await raw.purge([...projects], gone);
				missed = false;
			} catch (error) {
				if (!(error instanceof MemoryLater)) throw error;
			}
		}
		checkpoint();
	}

	return {
		size: (what) => sizeOf(matching(what)),
		delete: (what) =>
			alone(() => {
				if (deps.activity && what.by !== "age") {
					const at = clock();
					note([{ kind: "activity", what, at }]);
					deps.activity.remove(what, at);
				}
				return deleteFound(matching(what), wholeFolders(what));
			}),
		counts: () =>
			alone(async () => {
				const at = clock();
				note([{ kind: "counts", at }]);
				deps.activity?.removeCounts(at);
			}),
		sizeBefore: (before) => sizeOf(found(endedBefore(before))),
		deleteBefore: (before) =>
			alone(() => deleteFound(found(endedBefore(before)), undefined, "kept")),
		forget: (projectId) =>
			alone(async () => {
				if (!projectOf(projectId))
					throw new NeoError("NOT_FOUND", "No such project");
				note([{ kind: "project", id: projectId, at: clock() }]);
				await drop(projectId);
			}),
		finish: () => alone(finishNow),
		filesLeft: () => {
			missed = true;
		},
		after: (work) => {
			tail = Promise.all([tail, work]);
		},
		tell,
		onRemove(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

import { setImmediate as breathe } from "node:timers/promises";
import {
	type MemoryDelete,
	type MemoryDeleteSize,
	type MemoryPageChoice,
	NeoError,
} from "@neo/shared";
import { and, count, eq, gt, inArray, lt, type SQL } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryImported,
	memoryProject,
	memoryRunningNote,
	memoryRunningSummary,
	memorySession,
} from "../db/schema.js";
import type { Activity } from "./activity/store.js";
import type { AgentErasure, AgentFiles } from "./agent-files/store.js";
import type { Decision, DecisionLog } from "./decisions.js";
import { MemoryLater } from "./errors.js";
import { monthsBefore } from "./keep.js";
import type { RawSession, RawStore } from "./raw-store.js";
import type { NoteStatus } from "./running/status.js";

// Deleting for good. Every deletion is noted first, in the list of decisions (ids only), all of it before anything goes: what
// was noted goes, if not now then at the next round or start (and again after a restore). Then, in small steps: whatever
// listens (the search index), the files, the key when a project has nothing left, the rows. Deleting conversations keeps the
// project and its answers; only `forget` removes those. Nothing here reads or logs a conversation.

/** How many sessions go in one step. */
const STEP = 25;
/** How many decisions are written down in one call. */
const NOTED_AT_ONCE = 10_000;

/** What is about to be deleted: sessions, and projects that go as a whole. */
export interface Removing {
	projects: string[];
	sessions: RawSession[];
}

export type RemovalListener = (going: Removing) => Promise<void> | void;

export type Deletion = MemoryDelete | { forget: string };

/** What was made of conversations: the facts, what still waits to be drawn, and copies of both. */
export interface Drawn {
	/** The facts `what` would delete. */
	matching(what: Deletion): string[];
	/**
	 * Deletes the noted `facts` and what belongs to `what` besides. `whole`: the projects whose data goes as a whole;
	 * `touched`: the others that lose something. All that is in the database is gone before the first await.
	 */
	remove(
		what: Deletion,
		facts: string[],
		projects: { whole: string[]; touched: string[] },
	): Promise<void>;
	/** The keep time takes these sessions: what was made of them stays, without their words. */
	aged(sessions: string[]): void;
	/** What noted deletions left, after a restart or a restore. */
	finish(noted: {
		facts: string[];
		projects: string[];
		/** Deleted sessions, without those the keep time took. */
		sessions: string[];
		/** Those the keep time took. */
		aged: string[];
		/** The projects that lost one of `sessions`: the copies of their memory in chats go again. */
		touched: string[];
	}): Promise<void>;
}

/** What was imported without a conversation of its own, or beside one: the deletions take it too. */
export interface Imported {
	/** The ids `what` takes; `sessions`: the conversations it takes; `before`: the time an age takes what is older than. */
	going(
		what: MemoryDelete | { forget: string } | { before: number },
		sessions: { deviceId: string; externalId: string }[],
		before?: number,
	): string[];
	/** What the list of decisions has to say about them, so that no import brings them back. */
	marks(ids: string[]): Decision[];
	drop(ids: string[]): void;
}

export interface Removal {
	/** How much a `MemoryDelete` would delete. */
	size(what: MemoryDelete): MemoryDeleteSize;
	/** Deletes it and returns how much that was. Throws `NeoError` UNAVAILABLE when it cannot be noted. */
	delete(what: MemoryDelete): Promise<MemoryDeleteSize>;
	/** The token sums of folders answered No. */
	counts(): Promise<void>;
	/** The conversations that ended before `before` (ms). */
	sizeBefore(before: number): MemoryDeleteSize;
	/** Whether a keep time from `before` on would delete something: conversations, or what was imported. */
	anyBefore(before: number): boolean;
	deleteBefore(before: number): Promise<MemoryDeleteSize>;
	/** The whole project: its name, answers, grants, conversations, files and key. */
	forget(projectId: string, choice?: MemoryPageChoice): Promise<void>;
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
	/**
	 * Called the moment the owner asks to delete or forget, before anything else, so that what would bring it back can stop.
	 * Not for the keep time.
	 */
	onDelete(listener: (what: Deletion) => void): void;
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
	/** The numbers computers gave about their running notes go with what they reported. */
	noteStatus?: Pick<NoteStatus, "forget">;
	/** Facts and what waits. The keep time leaves facts and only says which conversations it took. */
	drawn?: Drawn;
	/** The shared folder: what computers wrote there goes like what they reported. */
	agentFiles?: Pick<AgentFiles, "erase">;
	/** Topics left without a fact go with their names. */
	topics?: { sweep(): void };
	/** Notes and summaries imported from claude-mem. */
	imported?: Imported;
	/** Memory's pages: how much of them goes with whole projects, and what is noted for them beside the deletion. */
	pages?: {
		/** Absent while Notes is off: there is nothing to count in. */
		size?(projects: string[]): Partial<MemoryDeleteSize>;
		records(projects: string[], choice: MemoryPageChoice): Decision[];
	};
}): Removal {
	const { db, raw, decisions, clock, drawn } = deps;
	const listeners = new Set<RemovalListener>();
	const asked = new Set<(what: Deletion) => void>();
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
				deviceId: memorySession.deviceId,
				externalId: memorySession.externalId,
				rows: memorySession.rows,
				bytes: memorySession.bytes,
			})
			.from(memorySession)
			.where(where)
			.all();
	type Found = ReturnType<typeof found>;
	/**
	 * The notes and summaries that go: the running ones of these conversations, and the imported ones `imported` names.
	 * Counted before anything goes.
	 */
	function written(list: Found, imported: string[]) {
		let notes = 0;
		let summaries = 0;
		const sessions = list.map((s) => s.id);
		for (let from = 0; from < sessions.length; from += NOTED_AT_ONCE) {
			const piece = sessions.slice(from, from + NOTED_AT_ONCE);
			notes +=
				db
					.select({ n: count() })
					.from(memoryRunningNote)
					.where(inArray(memoryRunningNote.sessionId, piece))
					.get()?.n ?? 0;
			summaries +=
				db
					.select({ n: count() })
					.from(memoryRunningSummary)
					.where(inArray(memoryRunningSummary.sessionId, piece))
					.get()?.n ?? 0;
		}
		for (let from = 0; from < imported.length; from += NOTED_AT_ONCE)
			for (const { type, n } of db
				.select({ type: memoryImported.type, n: count() })
				.from(memoryImported)
				.where(
					inArray(
						memoryImported.id,
						imported.slice(from, from + NOTED_AT_ONCE),
					),
				)
				.groupBy(memoryImported.type)
				.all())
				if (type === "note") notes += n;
				else summaries += n;
		return { notes, summaries };
	}
	const sizeOf = (
		list: Found,
		imported: string[],
		facts = 0,
	): MemoryDeleteSize => ({
		sessions: list.filter((s) => s.rows > 0).length,
		bytes: list.reduce((sum, s) => sum + s.bytes, 0),
		facts,
		...written(list, imported),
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
		// in pieces: what was imported is more than one call can take as arguments
		for (let from = 0; from < list.length; from += NOTED_AT_ONCE)
			if (!decisions.record(...list.slice(from, from + NOTED_AT_ONCE)))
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

	/** What the list says about conversations that are deleted: with it their computers cannot send them again. */
	const noted = (list: Found, facts?: "kept"): Decision[] =>
		list.map((s) => ({
			kind: "session",
			project: s.projectId,
			id: s.id,
			device: s.deviceId,
			external: s.externalId,
			at: clock(),
			facts,
		}));
	const factRecords = (ids: string[]): Decision[] =>
		ids.map((id) => ({ kind: "fact", id, at: clock() }));

	/** What the keep time deletes: conversations, and what was imported of them or is as old. */
	async function deleteOld(list: Found, before: number) {
		const imported = deps.imported?.going({ before }, list) ?? [];
		note([...noted(list, "kept"), ...(deps.imported?.marks(imported) ?? [])]);
		const size = sizeOf(list, imported);
		deps.imported?.drop(imported);
		drawn?.aged(list.map((s) => s.id));
		await remove(list);
		return size;
	}

	/** What the owner deletes: conversations, and what was made of them. */
	async function deleteByOwner(what: MemoryDelete) {
		const list = matching(what);
		const whole = wholeFolders(what);
		// looked up now: by age, a fact goes with its conversation
		const facts = drawn?.matching(what) ?? [];
		const before =
			what.by === "age" ? monthsBefore(clock(), what.months) : undefined;
		const imported = deps.imported?.going(what, list, before) ?? [];
		const size = sizeWith(what, sizeOf(list, imported, facts.length));
		note([
			...noted(list),
			...factRecords(facts),
			...(deps.imported?.marks(imported) ?? []),
			...pageRecords([...whole], what),
		]);
		deps.imported?.drop(imported);
		// first: a conversation that goes takes with it what its facts are found by
		await drawn?.remove(what, facts, {
			whole: [...whole],
			touched: [...new Set(list.map((s) => s.projectId))],
		});
		await remove(list, whole);
		return size;
	}

	const projectOf = (id: string) =>
		db.select().from(memoryProject).where(eq(memoryProject.id, id)).get();

	/** With what of the pages goes, where whole projects do. */
	function sizeWith(
		what: MemoryDelete,
		size: MemoryDeleteSize,
	): MemoryDeleteSize {
		const whole = [...wholeFolders(what)];
		return whole.length > 0 && deps.pages
			? { ...size, ...deps.pages.size?.(whole) }
			: size;
	}

	const pageRecords = (projects: string[], choice: object): Decision[] => {
		if (projects.length === 0 || !deps.pages) return [];
		const { keepMine, takenToo } = choice as MemoryPageChoice;
		return deps.pages.records(projects, { keepMine, takenToo });
	};

	/** Takes files of the shared folder; their names leave the database's old pages too. */
	async function eraseFiles(what: AgentErasure) {
		if (!deps.agentFiles) return;
		await deps.agentFiles.erase(what);
		checkpoint();
	}

	/** What the shared folder holds of what `what` deletes. After the rest: a folder that is away keeps none of it here. */
	async function eraseShared(what: MemoryDelete) {
		if (what.by === "age") return;
		await eraseFiles(
			what.by === "everything"
				? "computers"
				: what.by === "device"
					? { device: what.device }
					: { project: what.project, devices: what.devices },
		);
	}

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
		deps.topics?.sweep();
		checkpoint();
		// once more: rows that arrived between the first telling and the project's end
		await tell({ projects: [projectId], sessions: [] });
		await eraseFiles({ project: projectId });
	}

	async function finishNow() {
		const projects = new Set<string>();
		/** Session id to its project. */
		const sessions = new Map<string, string>();
		/** Sessions the keep time took: what was drawn from them stays as it is. */
		const aged = new Set<string>();
		const facts: string[] = [];
		for (const d of decisions.read().decisions) {
			if (d.kind === "project") projects.add(d.id);
			else if (d.kind === "session") {
				sessions.set(d.id, d.project);
				if (d.facts === "kept") aged.add(d.id);
			} else if (d.kind === "fact") facts.push(d.id);
		}
		const taken = [...sessions].filter(([id]) => !aged.has(id));
		if (untold)
			await drawn?.finish({
				facts,
				projects: [...projects],
				sessions: taken.map(([id]) => id),
				aged: [...aged],
				touched: [...new Set(taken.map(([, project]) => project))],
			});
		if (projects.size === 0 && sessions.size === 0) return;
		for (const id of projects)
			if (projectOf(id)) await drop(id);
			// a shared folder that was away when its project went; still away, it is tried at the next start
			else await eraseFiles({ project: id }).catch(() => {});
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
		size(what) {
			const list = matching(what);
			const before =
				what.by === "age" ? monthsBefore(clock(), what.months) : undefined;
			return sizeWith(
				what,
				sizeOf(
					list,
					deps.imported?.going(what, list, before) ?? [],
					drawn?.matching(what).length ?? 0,
				),
			);
		},
		delete: (what) => {
			for (const listener of asked) listener(what);
			return alone(async () => {
				if (deps.activity && what.by !== "age") {
					const at = clock();
					note([{ kind: "activity", what, at }]);
					deps.activity.remove(what, at);
					deps.noteStatus?.forget(what, at);
				}
				const size = await deleteByOwner(what);
				await eraseShared(what);
				return size;
			});
		},
		counts: () =>
			alone(async () => {
				const at = clock();
				note([{ kind: "counts", at }]);
				deps.activity?.removeCounts(at);
			}),
		sizeBefore(before) {
			const list = found(endedBefore(before));
			return sizeOf(list, deps.imported?.going({ before }, list) ?? []);
		},
		anyBefore(before) {
			const list = found(endedBefore(before));
			return (
				list.some((s) => s.rows > 0) ||
				(deps.imported?.going({ before }, list).length ?? 0) > 0
			);
		},
		deleteBefore: (before) =>
			alone(() => deleteOld(found(endedBefore(before)), before)),
		forget: (projectId, choice = {}) => {
			for (const listener of asked) listener({ forget: projectId });
			return alone(async () => {
				if (!projectOf(projectId))
					throw new NeoError("NOT_FOUND", "No such project");
				const what = { forget: projectId };
				const facts = drawn?.matching(what) ?? [];
				const sessions = found(eq(memorySession.projectId, projectId));
				const imported = deps.imported?.going(what, sessions) ?? [];
				note([
					...noted(sessions),
					// before the project's own record, so that the choice is there whenever the deletion is
					...pageRecords([projectId], choice),
					{ kind: "project", id: projectId, at: clock() },
					...factRecords(facts),
					...(deps.imported?.marks(imported) ?? []),
				]);
				deps.imported?.drop(imported);
				await drawn?.remove(what, facts, { whole: [projectId], touched: [] });
				await drop(projectId);
			});
		},
		finish: () => alone(finishNow),
		filesLeft: () => {
			missed = true;
		},
		after: (work) => {
			tail = Promise.all([tail, work]);
		},
		tell,
		onDelete: (listener) => void asked.add(listener),
		onRemove(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

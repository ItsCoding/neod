import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { type MemoryIndexStatus, type MemoryRow, NeoError } from "@neo/shared";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memorySession } from "../../db/schema.js";
import { notesDocs } from "../docs.js";
import { MemoryLater } from "../errors.js";
import type { MemoryLocations } from "../location.js";
import type { RawSession, RawStore } from "../raw-store.js";
import type { Removing } from "../remove.js";
import { type IndexClient, IndexDown } from "./client.js";
import type { ModelState } from "./model.js";
import type {
	Generation,
	IndexRow,
	WorkerReply,
	WorkerRequest,
} from "./protocol.js";

// Brings the stored conversations into the search index, in the background. The queue is not stored of its own: words are
// due for every session with rows the index has not read (`memory_session.indexed_rows`), vectors for what the index has
// without one. Both survive a restart.

const ROWS = 500;
const EMBED_MOST = 4;
/** While something waits and cannot go on, looked at again so often. */
const RETRY_MS = 60_000;
/** A session that failed so often is left until neod starts again. */
const GIVE_UP = 3;
/** The rate is that of the last so many embedded pieces, and nothing is estimated before so many. */
const RATE_PIECES = 500;
const ESTIMATE_AFTER = 200;
/** A rebuild needs the live index's bytes times this free beside it. */
const REBUILD_ROOM = 1.3;
/** While documents wait, listing them again after a change takes no more than one part in so many of the time. */
const WALK_SHARE = 20;

type Reply = WorkerReply & { ok: true };
type Counts = { meaning: number; unembedded: number };
const NONE: Counts = { meaning: 0, unembedded: 0 };

/**
 * What is indexed besides the conversations: each fact, Assistant chat, running note and summary as one session of its own,
 * in a project no search of conversations holds. `version` rises or falls with every change; the index keeps it, so nothing
 * is sent twice.
 */
export interface IndexDocs {
	list(): IndexDoc[];
	read(session: string): IndexRow[];
}
export interface IndexDoc {
	session: string;
	project: string;
	version: number;
	/** The computer a search can narrow to; absent: no computer's. */
	device?: string;
}
/** Conversations have random ids; these beginnings are no such id. */
const isDoc = (session: string) =>
	/^(?:fact|chat|note|summary|page)_/.test(session);

export interface Indexer {
	/** A fact or a chat changed or went. */
	changed(): void;
	/** Takes the facts and chats that changed or went out now, without waiting for its turn (also with a full disk). */
	forget(): Promise<void>;
	start(): void;
	stop(): void;
	/** Rows of a session were stored. */
	stored(session: RawSession): void;
	/**
	 * Takes what is being deleted out of the index, before the files and rows go. When the index cannot do it, it is thrown
	 * away and built again. Rejects only when the index folder cannot be emptied.
	 */
	remove(going: Removing): Promise<void>;
	/** Builds a second index beside the one in use, which takes its place when it is complete. Throws `NeoError`. */
	rebuild(): Promise<void>;
	/** Null: no rebuild is under way. */
	rebuildPercent(): number | null;
	status(): MemoryIndexStatus;
	/** The index was compared with the database: it holds nothing the database does not have. */
	ready(): boolean;
	/** The sessions that are being deleted or were. */
	going(): ReadonlySet<string>;
	/** Resolves when nothing is being done now. For tests. */
	settled(): Promise<void>;
}

/** A code or a class name, never a message: a message may quote stored text. */
const codeOf = (error: unknown) => {
	const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
	const said = typeof code === "string" ? code : name;
	return typeof said === "string" && /^[\w-]{1,40}$/.test(said)
		? said
		: "unknown";
};

async function bytesBelow(dir: string): Promise<number> {
	const names = await readdir(dir, { recursive: true }).catch(() => []);
	let total = 0;
	for (const name of names) {
		const found = await stat(join(dir, name)).catch(() => null);
		if (found?.isFile()) total += found.size;
	}
	return total;
}

export function createIndexer(deps: {
	db: Db;
	raw: Pick<RawStore, "read">;
	client: IndexClient;
	places: Pick<MemoryLocations, "low" | "root" | "state">;
	dirs: { index: string };
	model: { state(): ModelState };
	/** A hardware check runs: nothing is imported meanwhile. */
	holds?: () => boolean;
	docs?: IndexDocs;
	/** A restore still puts conversations back: none are imported meanwhile. */
	restoring?: () => boolean;
	/** The index process answered and was compared with the database, the first time. */
	answered?: () => void;
	/** The free bytes of the disk `path` is on. */
	free: (path: string) => Promise<number>;
	clock: () => number;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	retryMs?: number;
}): Indexer {
	const { db, raw, client, places, dirs, clock } = deps;

	// how far each session was when neod started, before any delivery: a restore must not be hidden by one
	const atStart = new Map(
		db
			.select({ id: memorySession.id, rows: memorySession.rows })
			.from(memorySession)
			.all()
			.map((s) => [s.id, s.rows]),
	);
	let snapshot: Map<string, number> | null = atStart;

	let started = false;
	let stopped = false;
	let compared = false;
	/** Another process answers than the one compared with. */
	let changed = false;
	let paused: MemoryIndexStatus["paused"] = null;
	const counts: Record<Generation, Counts> = { live: NONE, next: NONE };
	/** While a rebuild is under way: how far the new index has each session. */
	let next: Map<string, number> | null = null;
	/** The facts and chats each generation holds. */
	const inLive = new Map<string, IndexDoc>();
	const inNext = new Map<string, IndexDoc>();
	/**
	 * What there is to do with them, worked out by one look at all of them and then taken one by one: `stale`, what goes out;
	 * `live` and `next`, what each generation lacks, the next one at the end. Not stored: after a restart the first look
	 * makes it again from the database and what the index holds. Undefined: what the index holds changed as a whole.
	 */
	let work:
		| { stale: Map<string, string>; live: IndexDoc[]; next: IndexDoc[] }
		| undefined;
	/** Something was added, changed or went since the last look. */
	let dirty = true;
	let lookAfter = 0;

	function look() {
		const from = performance.now();
		dirty = false;
		const is = new Map(
			(deps.docs?.list() ?? []).map((doc) => [doc.session, doc]),
		);
		const stale = new Map<string, string>();
		for (const held of [inLive, inNext])
			for (const { session, project, version } of held.values()) {
				const now = is.get(session);
				if (now?.version !== version || now.project !== project)
					stale.set(session, project);
			}
		const all = [...is.values()].reverse();
		const lacking = (held: Map<string, IndexDoc>) =>
			all.filter(({ session }) => !held.has(session) || stale.has(session));
		work = { stale, live: lacking(inLive), next: lacking(inNext) };
		lookAfter =
			performance.now() + (WALK_SHARE - 1) * (performance.now() - from);
		return work;
	}

	/**
	 * The work, listed anew when something changed. While much waits that is not after every change: the looks would take
	 * more of the time than the work. What the owner deletes is asked for at once (`forget`, `remove`).
	 */
	function todo() {
		if (!work) return look();
		if (!dirty) return work;
		const waits =
			work.stale.size > 0 ||
			work.live.length > 0 ||
			(next !== null && work.next.length > 0);
		return waits && performance.now() < lookAfter ? work : look();
	}
	const gone = new Set<string>();
	const failures = new Map<string, number>();
	const aside = new Set<string>();
	/** Sessions that cannot be read now, until when. */
	const waiting = new Map<string, number>();
	let embedFailures = 0;
	let samples: { pieces: number; ms: number }[] = [];

	// what talks to the index goes one at a time, so that a removal never runs beside an addition
	let tail: Promise<unknown> = Promise.resolve();
	const alone = <T>(job: () => Promise<T>): Promise<T> => {
		const run = tail.then(job);
		tail = run.catch(() => {});
		return run;
	};

	const sessions = () =>
		db
			.select({
				id: memorySession.id,
				projectId: memorySession.projectId,
				deviceId: memorySession.deviceId,
				rows: memorySession.rows,
				indexedRows: memorySession.indexedRows,
			})
			.from(memorySession)
			.orderBy(desc(memorySession.lastAt))
			.all();
	type Session = ReturnType<typeof sessions>[number];
	const usable = (s: Session) => !gone.has(s.id) && !aside.has(s.id);
	const due = (s: Session) => (waiting.get(s.id) ?? 0) <= clock();

	const setIndexed = (id: string, rows: number) =>
		db
			.update(memorySession)
			.set({ indexedRows: rows })
			.where(eq(memorySession.id, id))
			.run();

	/** Every session's watermark, in one step. */
	const setAll = (rows: (s: Session) => number) =>
		db.transaction(() => {
			for (const s of sessions()) {
				const want = rows(s);
				if (s.indexedRows !== want) setIndexed(s.id, want);
			}
		});

	function note(reply: Reply, to: Generation) {
		counts[to] = reply.counts;
	}

	async function call(request: WorkerRequest, anyway = false): Promise<Reply> {
		return client.call(request, anyway ? { anyway } : undefined);
	}

	/** Throws the index away: it is filled again from the start. */
	async function drop() {
		await client.drop();
		next = null;
		inLive.clear();
		inNext.clear();
		work = undefined;
		counts.live = NONE;
		counts.next = NONE;
		snapshot = null;
		try {
			setAll(() => 0);
		} catch (error) {
			// the database cannot be written now: the next comparison reads them from the empty index
			changed = true;
			deps.log?.("memory: the index's progress could not be reset", {
				code: codeOf(error),
			});
		}
	}

	/** Removes from both generations; an index that cannot do it is thrown away. */
	async function removeFromIndex(
		projects: string[],
		list: { session: string; project: string }[],
	) {
		try {
			await call({ op: "remove", projects, sessions: list }, true);
			return true;
		} catch (error) {
			deps.log?.(
				"memory: the search index is thrown away, it could not delete",
				{
					code: codeOf(error),
				},
			);
			await drop();
			return false;
		}
	}

	/**
	 * Takes out of the index what the database does not have, or has less of (a restore), and sets the watermarks to what
	 * the index really holds (a lost folder: nothing).
	 */
	async function compare() {
		const live = await call({ op: "progress", to: "live" });
		const other = await call({ op: "progress", to: "next" });
		const now = new Map(sessions().map((s) => [s.id, s]));
		const entries = [...(live.sessions ?? []), ...(other.sessions ?? [])];
		for (const [held, has] of [
			[inLive, live.sessions],
			[inNext, other.sessions],
		] as const) {
			held.clear();
			for (const { session, project, last } of has ?? [])
				if (isDoc(session))
					held.set(session, { session, project, version: last });
		}
		work = undefined;
		const stale = new Map(
			entries
				// facts and chats are compared by their number, in every step
				.filter((entry) => !isDoc(entry.session))
				.filter((entry) => {
					const s = now.get(entry.session);
					return (
						!s ||
						s.projectId !== entry.project ||
						entry.last > (snapshot?.get(entry.session) ?? s.rows)
					);
				})
				.map((entry) => [entry.session, entry.project]),
		);
		note(live, "live");
		note(other, "next");
		if (stale.size) {
			const list = [...stale].map(([session, project]) => ({
				session,
				project,
			}));
			// thrown away: there is nothing left to compare
			if (!(await removeFromIndex([], list))) {
				compared = true;
				return;
			}
		}
		const holds = (list: typeof entries) =>
			new Map(
				list
					.filter((entry) => !stale.has(entry.session))
					.map((entry) => [entry.session, entry.last]),
			);
		const kept = holds(live.sessions ?? []);
		setAll((s) => kept.get(s.id) ?? 0);
		next = other.sessions ? holds(other.sessions) : null;
		if (!next) counts.next = NONE;
		snapshot = null;
		const first = !compared;
		compared = true;
		if (first) deps.answered?.();
	}

	function fail(id: string, code: string) {
		const times = (failures.get(id) ?? 0) + 1;
		failures.set(id, times);
		if (times < GIVE_UP) return;
		aside.add(id);
		deps.log?.("memory: a conversation could not be indexed", {
			code,
			session: id,
		});
	}

	/** True while the place of the conversations answers: then a session that cannot be read is its own fault. */
	async function placeAnswers() {
		try {
			await places.root(places.state().at);
			return true;
		} catch {
			return false;
		}
	}

	/** Gives the index the next rows of one session, for words. */
	async function words(to: Generation, s: Session, mark: number) {
		let rows: MemoryRow[];
		try {
			rows = await raw.read(
				{ id: s.id, projectId: s.projectId },
				mark + 1,
				ROWS,
			);
		} catch (error) {
			if (!(error instanceof MemoryLater)) return fail(s.id, codeOf(error));
			waiting.set(s.id, clock() + error.retryAfter * 1000);
			if (await placeAnswers()) fail(s.id, "later");
			return;
		}
		if (rows.length === 0 && !gone.has(s.id)) return fail(s.id, "no-rows");
		await alone(() => add(to, s, mark, rows));
	}

	async function add(
		to: Generation,
		s: Session,
		mark: number,
		rows: MemoryRow[],
	) {
		// deleted while it was read
		if (gone.has(s.id)) return;
		let reply: Reply;
		try {
			reply = await call({
				op: "add",
				to,
				session: { session: s.id, project: s.projectId, device: s.deviceId },
				rows: rows.map((row, i) => ({ ...row, number: mark + 1 + i })),
				upto: mark + rows.length,
			});
		} catch (error) {
			// refused, or the process ended on it: counted against the session
			if (
				error instanceof IndexDown &&
				["failed", "closed", "too-large"].includes(error.code)
			) {
				fail(s.id, error.code);
				if (error.code !== "closed") return;
			}
			throw error;
		}
		const last = reply.sessions?.[0]?.last ?? mark + rows.length;
		if (to === "live") setIndexed(s.id, last);
		else next?.set(s.id, last);
		note(reply, to);
		waiting.delete(s.id);
	}

	function measured(pieces: number, ms: number) {
		samples.push({ pieces, ms });
		let total = samples.reduce((sum, s) => sum + s.pieces, 0);
		while (samples[0] && total - samples[0].pieces >= RATE_PIECES) {
			total -= samples[0].pieces;
			samples = samples.slice(1);
		}
	}

	/** Takes out the facts and chats that changed or went. True: something was. To be run `alone`. */
	async function forgetOutdated(): Promise<boolean> {
		const { stale } = todo();
		if (!stale.size) return false;
		const list = [...stale].map(([session, project]) => ({ session, project }));
		await removeFromIndex([], list);
		for (const { session } of list) {
			inLive.delete(session);
			inNext.delete(session);
			stale.delete(session);
		}
		return true;
	}

	/** Gives the index one fact or chat it does not hold. True: there was one. */
	async function missing(to: Generation): Promise<boolean> {
		const held = to === "live" ? inLive : inNext;
		const { stale, [to]: list } = todo();
		// a change came in since the step began: what is outdated goes first
		if (stale.size) return true;
		// taken in by now, or given up on
		let doc = list.at(-1);
		while (doc && (held.has(doc.session) || aside.has(doc.session))) {
			list.pop();
			doc = list.at(-1);
		}
		if (!doc || !deps.docs) return false;
		const { read } = deps.docs;
		await alone(async () => {
			const { session, project, version, device = "neod" } = doc;
			try {
				const reply = await call({
					op: "add",
					to,
					session: { session, project, device },
					rows: read(session),
					upto: version,
				});
				held.set(session, doc);
				note(reply, to);
			} catch (error) {
				if (
					error instanceof IndexDown &&
					["failed", "closed", "too-large"].includes(error.code)
				) {
					fail(session, error.code);
					if (error.code !== "closed") return;
				}
				throw error;
			}
		});
		return true;
	}

	/** True when something was embedded, or may be at once. */
	async function embed(to: Generation) {
		const from = clock();
		let reply: Reply;
		try {
			reply = await call({ op: "embed", to, max: EMBED_MOST });
		} catch (error) {
			// the index counts a failure against the piece and leaves it out after some: a few tries at once
			if (
				error instanceof IndexDown &&
				error.code === "failed" &&
				++embedFailures <= GIVE_UP
			)
				return true;
			throw error;
		}
		embedFailures = 0;
		note(reply, to);
		if (!reply.embedded) return false;
		measured(reply.embedded, clock() - from);
		return true;
	}

	/** One thing to do. False: nothing can be done now. */
	async function step(): Promise<boolean> {
		if (deps.holds?.()) {
			paused = "hardware-check";
			return false;
		}
		await mkdir(dirs.index, { recursive: true, mode: 0o700 });
		if (await places.low({ location: "disk" }, dirs.index)) {
			paused = "disk-full";
			return false;
		}
		if (!compared || changed) {
			// once compared it stays ready: a comparison after a restart of the index process takes nothing back
			const restarted = changed;
			changed = false;
			try {
				await alone(compare);
			} catch (error) {
				changed = restarted;
				throw error;
			}
			paused = null;
			return true;
		}
		paused = null;
		// a process that did not answer is asked again, also when nothing waits for it
		if (client.down()) note(await call({ op: "progress", to: "live" }), "live");
		// what was changed or deleted goes first
		if (await alone(forgetOutdated)) return true;
		if (deps.restoring?.()) return false;
		const all = sessions();
		const open = all.filter((s) => usable(s) && due(s));
		const behind = open.find((s) => s.rows > s.indexedRows);
		if (behind) {
			await words("live", behind, behind.indexedRows);
			return true;
		}
		if (await missing("live")) return true;
		const rebuilt = next;
		if (rebuilt) {
			const lacking = open.find((s) => s.rows > (rebuilt.get(s.id) ?? 0));
			if (lacking) {
				await words("next", lacking, rebuilt.get(lacking.id) ?? 0);
				return true;
			}
		}
		if (rebuilt && (await missing("next"))) return true;
		if (deps.model.state().state === "ready") {
			if (counts.live.unembedded > 0) return alone(() => embed("live"));
			if (rebuilt && counts.next.unembedded > 0)
				return alone(() => embed("next"));
		}
		if (
			rebuilt &&
			counts.next.unembedded === 0 &&
			!all.some((s) => usable(s) && s.rows > (rebuilt.get(s.id) ?? 0))
		) {
			await alone(async () => {
				// a removal meanwhile may have thrown the index away
				if (next !== rebuilt) return;
				await call({ op: "swap" });
				setAll((s) => rebuilt.get(s.id) ?? 0);
				counts.live = counts.next;
				counts.next = NONE;
				next = null;
				inLive.clear();
				for (const [id, doc] of inNext) inLive.set(id, doc);
				inNext.clear();
				work = undefined;
			});
			return true;
		}
		return false;
	}

	/** After something went wrong. True: go on at once. */
	async function trouble(error: unknown): Promise<boolean> {
		const code = codeOf(error instanceof IndexDown ? error.code : error);
		if (error instanceof IndexDown) {
			if (error.code === "damaged") {
				deps.log?.("memory: the search index is damaged, it starts again");
				await alone(drop);
				return true;
			}
			if (error.code === "no-space") {
				paused = "disk-full";
				return false;
			}
		}
		paused = "unavailable";
		deps.log?.("memory: indexing does not go on", {
			code: error instanceof IndexDown ? error.code : code,
		});
		return false;
	}

	/** Something is left that a later look may get on with. */
	const outstanding = () =>
		!compared ||
		client.down() ||
		paused !== null ||
		next !== null ||
		// a chat grows without a word to the indexer: looked at again after a while
		deps.docs !== undefined ||
		counts.live.unembedded > 0 ||
		sessions().some((s) => usable(s) && s.rows > s.indexedRows);

	let running: Promise<void> | undefined;
	let again = false;
	let timer: NodeJS.Timeout | undefined;

	async function run() {
		// a chat grows without a word: looked for again with every run
		dirty = true;
		while (!stopped) {
			let more: boolean;
			try {
				more = await step();
			} catch (error) {
				more = await trouble(error).catch((second) => {
					paused = "unavailable";
					deps.log?.("memory: indexing does not go on", {
						code: codeOf(second),
					});
					return false;
				});
			}
			if (!more) break;
			// requests are answered between two steps
			await new Promise((resolve) => setImmediate(resolve));
		}
		if (stopped || !outstanding()) return;
		timer = setTimeout(wake, deps.retryMs ?? RETRY_MS);
		timer.unref();
	}

	function wake() {
		if (!started || stopped) return;
		clearTimeout(timer);
		if (running) {
			again = true;
			return;
		}
		running = run()
			.catch((error) => {
				deps.log?.("memory: indexing stopped", { code: codeOf(error) });
			})
			.finally(() => {
				running = undefined;
				if (!again) return;
				again = false;
				wake();
			});
	}

	const unlisten = client.onProcess(() => {
		changed = true;
		wake();
	});

	const rebuildPercent = () => {
		const rebuilt = next;
		if (!rebuilt) return null;
		let total = 0;
		let done = 0;
		for (const s of sessions().filter(usable)) {
			total += s.rows;
			done += Math.min(s.rows, rebuilt.get(s.id) ?? 0);
		}
		// the words are the quick part
		if (done < total) return Math.floor((10 * done) / total);
		const { meaning, unembedded } = counts.next;
		if (!meaning) return 99;
		return Math.min(
			99,
			10 + Math.floor((90 * (meaning - unembedded)) / meaning),
		);
	};

	return {
		start() {
			started = true;
			stopped = false;
			wake();
		},
		stop() {
			stopped = true;
			clearTimeout(timer);
			unlisten();
		},
		stored() {
			wake();
		},
		changed() {
			dirty = true;
			wake();
		},
		async forget() {
			await alone(() => {
				work = undefined;
				return forgetOutdated();
			});
			wake();
		},
		async remove({ projects, sessions: list }) {
			// marked at once: the queue leaves them, a search drops them
			for (const session of list) gone.add(session.id);
			await alone(async () => {
				// the facts of what goes are out of the database by now: out of the index before this returns
				work = undefined;
				await forgetOutdated();
				const deleted = await removeFromIndex(
					// the notes of a project stand in a file of their own, which goes with it
					[...projects, ...projects.map(notesDocs)],
					list.map((s) => ({ session: s.id, project: s.projectId })),
				);
				for (const held of [inLive, inNext])
					for (const { session, project } of held.values())
						if (projects.map(notesDocs).includes(project)) held.delete(session);
				work = undefined;
				if (!deleted || !projects.length) return;
				// a project's pieces went as a whole: what of it is still stored is read again
				for (const s of sessions())
					if (projects.includes(s.projectId) && !gone.has(s.id)) {
						setIndexed(s.id, 0);
						next?.delete(s.id);
					}
			});
			wake();
		},
		async rebuild() {
			if (next) return;
			if (deps.model.state().state !== "ready")
				throw new NeoError("UNAVAILABLE", "The search model is not ready yet");
			await mkdir(dirs.index, { recursive: true, mode: 0o700 });
			const need = Math.ceil(REBUILD_ROOM * (await bytesBelow(dirs.index)));
			if ((await deps.free(dirs.index)) < need)
				throw new NeoError(
					"CONFLICT",
					`Rebuild needs ${Math.max(1, Math.ceil(need / 1e9))} GB free`,
				);
			await alone(async () => {
				try {
					await call({ op: "rebuild" });
				} catch (error) {
					if (!(error instanceof IndexDown)) throw error;
					throw new NeoError("UNAVAILABLE", "Search is not ready yet");
				}
				counts.next = NONE;
				next = new Map();
				inNext.clear();
				work = undefined;
			});
			wake();
		},
		rebuildPercent,
		status() {
			const stalled = paused ?? (client.down() ? "unavailable" : null);
			const rowsLeft = sessions()
				.filter(usable)
				.reduce((sum, s) => sum + Math.max(0, s.rows - s.indexedRows), 0);
			const rebuilt = next ? counts.next : NONE;
			const meaningLeft = counts.live.unembedded + rebuilt.unembedded;
			const pieces = samples.reduce((sum, s) => sum + s.pieces, 0);
			const ms = samples.reduce((sum, s) => sum + s.ms, 0);
			return {
				model: deps.model.state(),
				rowsLeft,
				meaningLeft,
				meaningTotal: counts.live.meaning + rebuilt.meaning,
				// no number with nothing behind it: the total is not known while rows wait
				secondsLeft:
					stalled || rowsLeft > 0 || pieces < ESTIMATE_AFTER || ms <= 0
						? null
						: Math.ceil((meaningLeft * ms) / pieces / 1000),
				paused: stalled,
				setAside: aside.size,
			};
		},
		ready: () => compared,
		going: () => gone,
		async settled() {
			while (running) await running;
		},
	};
}

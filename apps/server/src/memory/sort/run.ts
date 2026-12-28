import { randomUUID } from "node:crypto";
import {
	type MemoryFact,
	type MemorySortEstimate,
	MemorySortModel,
	type MemorySortRun,
	type MemorySortState,
	type MemorySortView,
	NeoError,
} from "@neo/shared";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import { type Usage, usageFromMessage } from "../../assistant/usage.js";
import type { Db } from "../../db/open.js";
import {
	memoryFactTopic,
	memoryRun,
	memorySortChange,
	memorySortRun,
	type SortBatch,
} from "../../db/schema.js";
import { heldBack } from "../facts/permission.js";
import {
	type FactFilter,
	type Facts,
	factDevice,
	type SortJudgement,
} from "../facts/store.js";
import type { Topics } from "../facts/topics.js";
import {
	BatchError,
	type Batches,
	type BatchResult,
} from "../pages/batches.js";
import { mayWrite, mayWriteFrom } from "../pages/input.js";
import { outgoing, type PageRequest } from "../pages/prompt.js";
import {
	SORT_FACTS,
	SORT_KNOWN,
	type SortAnswer,
	type SortLine,
	sortAnswer,
	sortPrice,
	sortRequest,
	worstMicros,
} from "./prompt.js";
import type { SortRecord } from "./record.js";

// "Sort in what is there": the facts from before topics, sent in batches, one batch at a time, up to the run's own cap.
// Nothing here starts by itself. What it made is noted, so that it can be taken back. No fact's words reach a log or an
// error, and what is kept of a batch names facts by their ids alone.

/** Requests of one batch. */
const REQUESTS = 8;
const EVERY_MS = 30_000;
/** How long a batch whose id never came is looked for: it ends within a day. */
const LOOK_MS = 26 * 60 * 60_000;
/** Changes taken back in one go, between which others are served. */
const UNDO_STEP = 500;

export interface SortingDeps {
	db: Db;
	facts: Facts;
	topics: Pick<Topics, "assign" | "names" | "unsort" | "sweep">;
	clock: () => number;
	batches: Batches;
	usage: Pick<Usage, "recordSort">;
	/** Outside the database: how a run that a restore brought back is told. */
	record: SortRecord;
	keyed(): boolean;
	/** False while nothing may be done with what is there, as while a restore is being worked through. */
	open(): boolean;
	/** A deletion of the project is noted, through or not. */
	deleted(project: string): boolean;
	/** The facts the search index finds for some words, closest first. Absent: facts are compared in their request only. */
	similar?: (words: string) => Promise<string[]>;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface Sorting {
	view(): MemorySortView;
	/** What sorting in what is there, or going on with a stopped run, would cost. Nothing is sent. */
	estimate(): Promise<MemorySortEstimate>;
	/** `capMicros`: the most the owner was shown; the run never goes above it. */
	start(model: MemorySortModel, capMicros: number): Promise<void>;
	/** Ends after what is already with Anthropic. */
	stop(): Promise<void>;
	/** Takes a run that is not through up again, with `capMicros` more at most. */
	goOn(capMicros: number): Promise<void>;
	/** Takes back what the last run made. */
	undo(): Promise<void>;
	/** One look: what came back is taken in, and the next batch goes. */
	tick(): Promise<void>;
	startTimer(): void;
	stopTimer(): void;
}

type Run = typeof memorySortRun.$inferSelect;
type Values = SQLiteUpdateSetSource<typeof memorySortRun>;
/** The facts of one request, chosen but not yet read for sending. */
interface Plan {
	project: string;
	facts: string[];
	known: string[];
}

const PROJECT_FACTS = { projects: null, everywhere: false } as const;

const pause = () => new Promise<void>((done) => setImmediate(done));

/**
 * A restore of neod was seen: a run that was going waits for a click. What was out counts at its most, and is only
 * deleted at Anthropic from here on.
 */
export function holdSorting(db: Db, at: number): void {
	for (const run of db
		.select()
		.from(memorySortRun)
		.where(inArray(memorySortRun.state, ["running", "stopping"]))
		.all())
		db.update(memorySortRun)
			.set({
				state: "stopped",
				reason: "restored",
				finishedAt: at,
				costMicros: run.costMicros + outOf(run.batch),
				batch: run.batch ? { ...run.batch, drop: true } : null,
			})
			.where(eq(memorySortRun.id, run.id))
			.run();
}

/** What the batch that is out can still cost. */
const outOf = (batch: SortBatch | null) =>
	batch && !batch.drop
		? Math.max(0, batch.worstMicros - (batch.takenMicros ?? 0))
		: 0;

export function createSorting(deps: SortingDeps): Sorting {
	const { db, facts, topics, clock, batches, log } = deps;
	let timer: ReturnType<typeof setInterval> | undefined;
	let ticking: Promise<void> | undefined;
	let takingBack: Promise<void> | undefined;
	let turn: Promise<unknown> = Promise.resolve();

	/** Start, Stop, Go on and Undo, one after another. */
	const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
		const next = turn.then(task, task);
		turn = next.catch(() => {});
		return next;
	};

	const get = (id: string) =>
		db.select().from(memorySortRun).where(eq(memorySortRun.id, id)).get();
	/** The run the screen is about: one taken back is none. */
	const last = () =>
		db
			.select()
			.from(memorySortRun)
			.where(ne(memorySortRun.state, "undone"))
			.orderBy(desc(memorySortRun.createdAt), desc(sql`rowid`))
			.limit(1)
			.get();

	/** Notes outside the database how far the run is; nothing of an older one. */
	const mark = (id: string) => {
		const run = last();
		if (run?.id === id)
			deps.record.write({
				run: run.id,
				seq: run.seq,
				cost: run.costMicros,
				out: outOf(run.batch),
			});
	};
	const update = (id: string, values: Values) =>
		void db
			.update(memorySortRun)
			.set({ ...values, seq: sql`${memorySortRun.seq} + 1` })
			.where(eq(memorySortRun.id, id))
			.run();
	const save = (id: string, values: Values) => {
		update(id, values);
		mark(id);
	};

	/**
	 * A database behind what was noted outside it was put back: its run waits for a click, and what was spent since counts.
	 * One that is going without a note of it came from somewhere else.
	 */
	function reconcile() {
		const run = last();
		if (!run) return;
		const noted = deps.record.read();
		const mine = noted?.run === run.id ? noted : undefined;
		const going = run.state === "running" || run.state === "stopping";
		if (mine ? mine.seq <= run.seq : !going) return;
		save(run.id, {
			costMicros: Math.max(
				run.costMicros + outOf(run.batch),
				mine ? mine.cost + mine.out : 0,
			),
			batch: run.batch ? { ...run.batch, drop: true } : null,
			...(going && {
				state: "stopped" as const,
				reason: "restored",
				finishedAt: clock(),
			}),
		});
	}

	const unsorted = (run?: string): FactFilter => ({
		...PROJECT_FACTS,
		unsorted: { run },
	});

	const textOf = (fact: MemoryFact) => outgoing(fact.title ?? fact.text);

	/** Whether a fact may go: by the rules of the pages, and never what reads like a permission. */
	function sending() {
		const projects = new Map<string, boolean>();
		const from = new Map<string, boolean>();
		return (fact: MemoryFact) => {
			const project = fact.project;
			if (project === null || heldBack(fact)) return false;
			if (!projects.has(project))
				projects.set(project, mayWrite(db, project) && !deps.deleted(project));
			if (!projects.get(project)) return false;
			const device = factDevice(fact);
			if (device === undefined) return true;
			const key = `${project} ${device}`;
			if (!from.has(key)) from.set(key, mayWriteFrom(db, project, device));
			return from.get(key) === true;
		};
	}

	async function price(scope: FactFilter): Promise<MemorySortEstimate> {
		const may = sending();
		const size = { facts: 0, bytes: 0 };
		let stays = 0;
		let cursor: string | undefined;
		do {
			const page = facts.list({ ...scope, cursor, limit: 200 });
			for (const fact of page.facts) {
				const text = may(fact) ? textOf(fact) : "";
				if (text === "") stays += 1;
				else {
					size.facts += 1;
					size.bytes += Buffer.byteLength(text, "utf8");
				}
			}
			cursor = page.cursor;
			// the server does one thing at a time: others come between the pages
			await pause();
		} while (cursor);
		return {
			facts: size.facts,
			stays,
			prices: MemorySortModel.options.map((model) => ({
				model,
				...sortPrice(model, size),
			})),
		};
	}

	function made(run: string): MemorySortRun["made"] {
		// of "lasting" only those marked as true for a while are counted
		const rows = db
			.select({
				field: memorySortChange.field,
				n: sql<number>`count(distinct ${memorySortChange.factId})`,
			})
			.from(memorySortChange)
			.where(
				and(
					eq(memorySortChange.runId, run),
					sql`(${memorySortChange.field} <> 'lasting' or ${memorySortChange.now} = '0')`,
				),
			)
			.groupBy(memorySortChange.field)
			.all();
		const counts = new Map(rows.map((row) => [row.field, row.n]));
		return {
			topics:
				db
					.select({
						n: sql<number>`count(distinct ${memoryFactTopic.topicId})`,
					})
					.from(memoryFactTopic)
					.where(eq(memoryFactTopic.sortRun, run))
					.get()?.n ?? 0,
			joined: counts.get("sameAs") ?? 0,
			replaced: counts.get("replacedBy") ?? 0,
			asked: counts.get("contradicts") ?? 0,
			faded: counts.get("lasting") ?? 0,
		};
	}

	function view(): MemorySortView {
		const run = last();
		return {
			key: deps.keyed(),
			unsorted: facts.total(unsorted()),
			run: run
				? {
						// `last` leaves out one that is taken back
						state: run.state as MemorySortState,
						model: run.model,
						total: run.total,
						through: Math.max(0, run.total - facts.total(unsorted(run.id))),
						sorted: run.sorted,
						stayed: run.stayed,
						unanswered: run.unanswered,
						costMicros: run.costMicros,
						capMicros: run.capMicros,
						reason: run.reason,
						made: made(run.id),
					}
				: null,
		};
	}

	const end = (
		id: string,
		state: "done" | "stopped" | "failed",
		reason: string | null = null,
	) =>
		save(id, {
			state,
			reason,
			finishedAt: clock(),
			// one that is still to be deleted at Anthropic is kept until it is
			...(!get(id)?.batch?.drop && { batch: null }),
		});

	/** Facts of the project that are closest to these, to compare them with. */
	async function knownFor(chunk: readonly MemoryFact[]): Promise<string[]> {
		if (!deps.similar) return [];
		const own = new Set(chunk.map((fact) => fact.id));
		const found = new Set<string>();
		for (const fact of chunk) {
			if (found.size >= SORT_KNOWN) break;
			const hits = await deps.similar(textOf(fact)).catch(() => []);
			// two for each, so that the first facts do not take every place
			let taken = 0;
			for (const id of hits)
				if (!own.has(id) && !found.has(id) && taken < 2) {
					found.add(id);
					taken += 1;
				}
		}
		return [...found];
	}

	/** Which facts go into which request. This waits; nothing is read for sending yet. */
	async function gather(ready: readonly MemoryFact[]): Promise<Plan[]> {
		const byProject = new Map<string, MemoryFact[]>();
		for (const fact of ready) {
			const project = fact.project as string;
			const list = byProject.get(project);
			if (list) list.push(fact);
			else byProject.set(project, [fact]);
		}
		const plans: Plan[] = [];
		for (const [project, list] of byProject)
			for (let from = 0; from < list.length; from += SORT_FACTS) {
				if (plans.length === REQUESTS) return plans;
				const chunk = list.slice(from, from + SORT_FACTS);
				plans.push({
					project,
					facts: chunk.map((fact) => fact.id),
					known: await knownFor(chunk),
				});
			}
		return plans;
	}

	const lineOf = (fact: MemoryFact, n: number, known: boolean): SortLine => ({
		n,
		known,
		kind: fact.kind,
		month: new Date(fact.happenedAt).toISOString().slice(0, 7),
		text: textOf(fact),
	});

	/**
	 * The requests, read now and without waiting, right before they go: an answer, a block, a noted deletion, forgetting
	 * or a change since they were chosen takes a fact out. As many as the cap leaves room for.
	 */
	function build(
		run: Run,
		model: MemorySortModel,
		plans: readonly Plan[],
	): {
		requests: (SortBatch["requests"][number] & { params: PageRequest })[];
		worst: number;
		capped: boolean;
	} {
		const may = sending();
		const now = (project: string, ids: string[], limit: number) =>
			ids.length === 0
				? []
				: facts
						.list({
							projects: [project],
							everywhere: false,
							state: "current",
							ids,
							limit,
						})
						.facts.filter((fact) => may(fact) && textOf(fact) !== "");
		const requests: (SortBatch["requests"][number] & {
			params: PageRequest;
		})[] = [];
		let worst = 0;
		for (const plan of plans) {
			const chunk = now(plan.project, plan.facts, SORT_FACTS);
			if (chunk.length === 0) continue;
			const known = now(plan.project, plan.known, SORT_KNOWN);
			const lines = [...chunk, ...known].map((fact, i) =>
				lineOf(fact, i + 1, i >= chunk.length),
			);
			const params = sortRequest(
				model,
				lines,
				// only the names this project's own computers may be told
				topics.names(plan.project, [plan.project]),
			);
			const most = worstMicros(model, params);
			if (run.costMicros + worst + most > run.capMicros)
				return { requests, worst, capped: true };
			worst += most;
			requests.push({
				id: `s_${randomUUID().replaceAll("-", "")}`,
				project: plan.project,
				facts: chunk.map((fact) => fact.id),
				known: known.map((fact) => fact.id),
				params,
			});
		}
		return { requests, worst, capped: false };
	}

	async function send(run: Run): Promise<void> {
		const model = MemorySortModel.parse(run.model);
		const ready: MemoryFact[] = [];
		while (ready.length === 0) {
			const next = facts.recent(unsorted(run.id), REQUESTS * SORT_FACTS);
			if (next.length === 0) return end(run.id, "done");
			const may = sending();
			const stays: string[] = [];
			for (const fact of next)
				if (may(fact) && textOf(fact) !== "") ready.push(fact);
				else stays.push(fact.id);
			if (stays.length > 0) {
				facts.sortSkip(run.id, stays);
				save(run.id, {
					stayed: sql`${memorySortRun.stayed} + ${stays.length}`,
				});
			}
			// one that cannot be opened has no words to judge
			if (ready.length === 0 && stays.length === 0) return end(run.id, "done");
			await pause();
		}
		const plans = await gather(ready);
		// from here to the sending nothing waits: the run may have been stopped, taken back or followed by another
		const current = last();
		if (current?.id !== run.id || current.state !== "running" || !deps.open())
			return;
		const { requests, worst, capped } = build(current, model, plans);
		if (requests.length === 0) {
			if (capped) end(run.id, "stopped", "cap");
			return;
		}
		const batch: SortBatch = {
			id: null,
			at: clock(),
			worstMicros: worst,
			requests: requests.map(({ params: _, ...request }) => request),
		};
		save(run.id, { batch });
		try {
			const id = await batches.submit(
				requests.map(({ id, params }) => ({ id, params })),
				() => deps.open() && deps.keyed(),
			);
			save(run.id, { batch: { ...batch, id } });
		} catch (error) {
			if (!(error instanceof BatchError)) throw error;
			// what may have gone is looked for at the next look
			if (error.mayHaveRun) return;
			save(run.id, { batch: null });
			// refused, or removed while the requests were put together
			if (error.code === "no-key" || (error.code === "held" && !deps.keyed()))
				end(run.id, "failed", "no-key");
			else if (error.code === "api" && error.status !== 429)
				end(run.id, "failed", "refused");
		}
	}

	/** One answered request: its topics, and what it found of its facts. */
	function apply(
		run: string,
		request: SortBatch["requests"][number],
		answer: SortAnswer,
	) {
		const ids = [...request.facts, ...request.known];
		const at = (n: number | null, self: string) => {
			const id = n === null ? undefined : ids[n - 1];
			return id === self ? undefined : id;
		};
		const found: SortJudgement[] = [];
		const left = new Set(request.facts);
		for (const item of answer) {
			const id = request.facts[item.n - 1];
			if (!id || !left.delete(id)) continue;
			topics.assign(id, item.topics, "neod", run);
			found.push({
				id,
				lasting: item.lasting,
				same: at(item.same, id),
				replaces: at(item.replaces, id),
				opposite: at(item.opposite, id),
			});
		}
		facts.sortIn(run, found);
		facts.sortSkip(run, [...left]);
		return { sorted: found.length, unanswered: left.size };
	}

	/**
	 * One result: its cost, what it says and that it was taken, all or nothing, so that a restart in between counts
	 * nothing twice. False: nothing came of the request.
	 */
	function take(id: string, result: BatchResult): boolean {
		const took = db.transaction(() => {
			const run = get(id);
			const batch = run?.batch;
			const request = batch?.requests.find((r) => r.id === result.id);
			if (!run || !batch || !request) return false;
			if (batch.taken?.includes(result.id)) return true;
			// nothing is billed for one that failed, and its facts go again
			if (!("message" in result)) return false;
			const { costMicros } = deps.usage.recordSort(
				run.model,
				usageFromMessage(result.message),
				id,
			);
			const answer =
				result.message.stop_reason === "end_turn"
					? sortAnswer(
							result.message.content
								.map((block) =>
									block.type === "text" ? (block.text ?? "") : "",
								)
								.join(""),
						)
					: null;
			const { sorted, unanswered } = apply(id, request, answer ?? []);
			update(id, {
				costMicros: sql`${memorySortRun.costMicros} + ${costMicros}`,
				sorted: sql`${memorySortRun.sorted} + ${sorted}`,
				unanswered: sql`${memorySortRun.unanswered} + ${unanswered}`,
				batch: {
					...batch,
					taken: [...(batch.taken ?? []), result.id],
					takenMicros: (batch.takenMicros ?? 0) + costMicros,
				},
			});
			return true;
		});
		mark(id);
		return took;
	}

	/**
	 * The batch whose id never came: an ended one whose results hold an id of these requests. "wait": one that is not
	 * ended yet may be it.
	 */
	async function identify(
		run: Run,
		batch: SortBatch,
	): Promise<string | "wait" | null> {
		const ours = new Set(batch.requests.map((request) => request.id));
		const pages = new Set(
			db
				.select({ id: memoryRun.batchId })
				.from(memoryRun)
				.all()
				.map((row) => row.id),
		);
		const since = batch.at ?? run.createdAt;
		const found = (await batches.since(Math.min(since, clock()))).filter(
			(c) => !pages.has(c.batch),
		);
		for (const { batch: id, ended } of found) {
			if (!ended) continue;
			try {
				for await (const result of batches.results(id))
					if (ours.has(result.id)) return id;
			} catch (error) {
				if (!(error instanceof BatchError && error.code === "gone"))
					throw error;
			}
		}
		return clock() - since <= LOOK_MS && found.some((c) => !c.ended)
			? "wait"
			: null;
	}

	/** A batch whose answer is not wanted: cancelled, and deleted at Anthropic once it has ended. */
	async function discard(run: Run, batch: SortBatch): Promise<void> {
		let id = batch.id;
		if (id === null) {
			const found = await identify(run, batch);
			if (found === "wait") return;
			if (found === null) return save(run.id, { batch: null });
			id = found;
			save(run.id, { batch: { ...batch, id } });
		}
		const status = await batches.status(id);
		if (status === "in_progress") return batches.cancel(id);
		if (status === "canceling") return;
		if (status === "ended") await batches.remove(id);
		save(run.id, { batch: null });
	}

	/** Counts what is out at its most; `drop`: it is still to be deleted at Anthropic. */
	const countWorst = (id: string, drop: boolean) => {
		const batch = get(id)?.batch;
		if (!batch) return;
		save(id, {
			costMicros: sql`${memorySortRun.costMicros} + ${outOf(batch)}`,
			batch: drop ? { ...batch, drop: true } : null,
		});
	};

	/** True: the batch is through, and the next may go. */
	async function collect(run: Run, batch: SortBatch): Promise<boolean> {
		try {
			let id = batch.id;
			if (id === null) {
				// sent, and no id came back: looked for before anything is sent again
				const found = await identify(run, batch);
				if (found === "wait") return false;
				if (found === null) {
					countWorst(run.id, false);
					return true;
				}
				id = found;
				save(run.id, { batch: { ...batch, id } });
			}
			const status = await batches.status(id);
			if (status === "gone") {
				countWorst(run.id, false);
				return true;
			}
			if (status !== "ended") return false;
			let answered = 0;
			let failed = 0;
			for await (const result of batches.results(id)) {
				if (take(run.id, result)) answered += 1;
				else failed += 1;
				await pause();
			}
			save(run.id, { batch: null });
			await batches.remove(id).catch(() => {});
			// every request refused: the next batch would be too
			if (answered === 0 && failed > 0 && get(run.id)?.state === "running") {
				end(run.id, "failed", "refused");
				return false;
			}
			return true;
		} catch (error) {
			if (!(error instanceof BatchError && error.code === "no-key"))
				throw error;
			// without a key it cannot be asked for: the run ends, and can be taken back
			countWorst(run.id, true);
			end(run.id, "failed", "no-key");
			return false;
		}
	}

	const remove = (id: string) =>
		void db.delete(memorySortRun).where(eq(memorySortRun.id, id)).run();

	/** Deletes at Anthropic what is still to be deleted, of whichever run, also of one taken back. */
	async function clearDropped(): Promise<void> {
		const waiting = db
			.select()
			.from(memorySortRun)
			.all()
			.filter((run) => run.batch?.drop);
		for (const run of waiting) {
			try {
				await discard(run, run.batch as SortBatch);
			} catch (error) {
				if (!(error instanceof BatchError)) throw error;
				// without a key it waits; a run that is going for it ends and says why
				const going = last();
				if (
					error.code === "no-key" &&
					going?.id === run.id &&
					(going.state === "running" || going.state === "stopping")
				)
					end(run.id, "failed", "no-key");
			}
			const now = get(run.id);
			if (now?.state === "undone" && !now.batch) remove(run.id);
		}
	}

	/** Takes back a run in steps, between which others are served. Goes on after a restart. */
	function takeBack(run: Run): Promise<void> {
		takingBack ??= (async () => {
			while (facts.sortUndo(run.id, UNDO_STEP)) await pause();
			topics.unsort(run.id);
			// a batch still to be deleted at Anthropic is remembered until it is
			if (get(run.id)?.batch?.drop) update(run.id, { state: "undone" });
			else remove(run.id);
		})().finally(() => {
			takingBack = undefined;
		});
		return takingBack;
	}

	async function look(): Promise<void> {
		if (!deps.open()) return;
		reconcile();
		await clearDropped();
		let run = last();
		if (!run) return;
		if (run.state === "undoing") return takeBack(run);
		// one batch at a time: the one to be deleted goes first
		if (run.batch?.drop) return;
		if (run.state !== "running" && run.state !== "stopping") return;
		if (run.batch && !(await collect(run, run.batch))) return;
		run = last();
		if (run?.state === "stopping") return end(run.id, "stopped");
		if (run?.state === "running") await send(run);
	}

	function tick(): Promise<void> {
		ticking ??= look()
			.catch((error) =>
				log?.("memory: sorting in could not go on", {
					code: error instanceof NeoError ? error.code : (error as Error).name,
				}),
			)
			.finally(() => {
				ticking = undefined;
			});
		return ticking;
	}

	const active = () => {
		const state = last()?.state;
		return state === "running" || state === "stopping" || state === "undoing";
	};
	const needsKey = () => {
		if (!deps.keyed())
			throw new NeoError("INVALID", "Claude is not set up on this server.");
	};
	const stoppedRun = () => {
		const run = last();
		return run?.state === "stopped" || run?.state === "failed"
			? run
			: undefined;
	};

	reconcile();

	return {
		view,
		estimate: () => {
			// going on leaves out what this run will not send again
			const run = stoppedRun();
			return price(unsorted(run?.id));
		},
		start: (model, capMicros) =>
			inTurn(async () => {
				needsKey();
				const size = await price(unsorted());
				if (active())
					throw new NeoError("CONFLICT", "Sorting in is already running.");
				const offered = size.prices.find((p) => p.model === model);
				if (!offered || size.facts === 0)
					throw new NeoError("INVALID", "There is nothing to sort in.");
				const id = randomUUID();
				db.insert(memorySortRun)
					.values({
						id,
						state: "running",
						model,
						capMicros: Math.min(capMicros, offered.capMicros),
						total: size.facts + size.stays,
						createdAt: clock(),
					})
					.run();
				mark(id);
				void tick();
			}),
		stop: () =>
			inTurn(async () => {
				const run = last();
				if (run?.state !== "running") return;
				// nothing to wait for: none is out, or the one that is out is only to be deleted
				if (!run.batch || run.batch.drop) return end(run.id, "stopped");
				save(run.id, { state: "stopping" });
				// what has not been worked on yet is not billed
				if (run.batch.id) await batches.cancel(run.batch.id).catch(() => {});
			}),
		goOn: (capMicros) =>
			inTurn(async () => {
				needsKey();
				reconcile();
				const stopped = stoppedRun();
				if (!stopped)
					throw new NeoError("CONFLICT", "There is nothing to go on with.");
				const size = await price(unsorted(stopped.id));
				const offered = size.prices.find((p) => p.model === stopped.model);
				if (!offered || size.facts === 0)
					throw new NeoError("INVALID", "There is nothing to sort in.");
				save(stopped.id, {
					state: "running",
					reason: null,
					finishedAt: null,
					// what was spent stays counted
					capMicros:
						stopped.costMicros + Math.min(capMicros, offered.capMicros),
				});
				void tick();
			}),
		undo() {
			// the run that was meant, also when another call waits before this one
			const meant = last()?.id;
			return inTurn(async () => {
				const run = last();
				if (!run || run.id !== meant) return;
				if (run.state === "running" || run.state === "stopping")
					throw new NeoError("CONFLICT", "Stop sorting in first.");
				save(run.id, { state: "undoing" });
				await takeBack(run);
			});
		},
		tick,
		startTimer() {
			clearInterval(timer);
			timer = setInterval(() => void tick(), EVERY_MS);
			timer.unref();
		},
		stopTimer() {
			clearInterval(timer);
			timer = undefined;
		},
	};
}

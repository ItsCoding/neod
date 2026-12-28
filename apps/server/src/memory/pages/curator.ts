import { randomBytes, randomUUID } from "node:crypto";
import {
	type AttentionItem,
	currentModelName,
	type MemoryFact,
	type MemoryPageSettings,
	type MemoryRun,
	type MemoryRunNow,
	type MemoryRunReason,
	memoryTextHash,
	storedModelName,
} from "@neo/shared";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lte,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import {
	knownModel,
	type Usage,
	usageFromMessage,
} from "../../assistant/usage.js";
import { hostZone, lastPlanned } from "../../backups/time.js";
import type { Db } from "../../db/open.js";
import {
	memoryPageCursor,
	memoryProject,
	memoryRun,
	memoryRunRequest,
	memoryRunSource,
	memorySortRun,
	setting,
} from "../../db/schema.js";
import type { NotesStore } from "../../notes/store.js";
import { heldBack } from "../facts/permission.js";
import { type Facts, factDevice } from "../facts/store.js";
import { acceptCheck, acceptWrite, type WriteSent } from "./accept.js";
import { BatchError, type Batches, type BatchResult } from "./batches.js";
import { createFlags, ownParagraphs } from "./check-mine.js";
import { fit, pagesBudget, worstCaseMicros } from "./cost.js";
import {
	type CollectDeps,
	collectWrite,
	isApart,
	type WriteInput,
} from "./input.js";
import { readBlocks } from "./notes-doc.js";
import {
	checkRequest,
	outgoing,
	type PageRequest,
	writeRequest,
} from "./prompt.js";
import type { Section } from "./section.js";
import type { PageChange, Pages } from "./store.js";
import { type DocEditor, ownerTook, syncPage } from "./sync.js";
import { noteHeldDrops } from "./weekly.js";

// The night's run. It asks collectWrite what each project has that is new, sends one batch within the pages' own limit,
// waits for it and applies the answers, a request and its cursor and cost in one transaction. Everything a run needs to
// go on after a restart is in its rows (ids and numbers, no text). Whatever is in doubt is thrown away and offered again
// the next night. A batch at Anthropic is deleted once it is done with; one that cannot be told to be neod's is never
// cancelled and never deleted.

export const PAGE_POLL_MS = 5 * 60_000;
/** A run that was missed is made up within this long. */
const LATE_MS = 24 * 60 * 60_000;
/** A batch expires after 24 hours: one that cannot be found after this is not looked for any more. */
const LOOK_MS = 26 * 60 * 60_000;
/** Nights in a row without an answer for a project before Home says so. */
const NIGHTS = 3;
const FROM_KEY = "memory.pages.from";
const FAILING_KEY = "memory.pages.failing";
const STORED_KEY = "memory.pages.stored";
/** How long Anthropic keeps a batch that nobody deletes. */
const STORED_MS = 29 * 24 * 60 * 60_000;
/** From how many paragraphs a night's drops can be held back (`guarded`). */
const HELD_FROM = 4;

/** What a request said of a fact, to see whether it says the same when the answer comes. */
const asSent = (fact: { state: string; text: string }) =>
	memoryTextHash(JSON.stringify([fact.state, fact.text]));
const saidNow = (fact: MemoryFact) =>
	asSent({ state: fact.state, text: outgoing(fact.text) });

const Failing = z.record(
	z.string(),
	z.strictObject({ n: z.number().int(), day: z.string() }),
);

export type RunNow = MemoryRunNow;

/** The nights, the newest first, without what names a batch at Anthropic. */
export function readRuns(db: Db, limit: number): MemoryRun[] {
	return db
		.select()
		.from(memoryRun)
		.orderBy(desc(memoryRun.startedAt), sql`rowid desc`)
		.limit(limit)
		.all()
		.map(({ batchId: _, batchRemovedAt: __, ...run }) => run);
}

export interface CuratorDeps {
	db: Db;
	clock: () => number;
	batches: Batches;
	/** Whether the Assistant has a key. */
	keyed(): boolean;
	/** False while nothing may leave: a restore is not finished, or what was deleted is not to be trusted. */
	ready(): boolean;
	settings(): MemoryPageSettings;
	usage: Pick<Usage, "recordPages" | "sourceMonthMicros">;
	section: Pick<Section, "ids" | "apply" | "rules" | "note" | "told">;
	pages: Pages;
	facts: Pick<Facts, "get" | "changed">;
	store: Pick<NotesStore, "get" | "loadDoc" | "tree">;
	editor: DocEditor;
	/** `mayWrite`, and no deletion of the project noted. */
	allowed(project: string): boolean;
	/** `mayWriteFrom`. */
	allowedFrom(project: string, device: string): boolean;
	/** The time zone the facts' days are named in. */
	zone?(): string | undefined;
	/** The server's, for the time of the run; tests name one. */
	serverZone?: string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface Curator {
	/** Every minute: the run at its time, the poll, what is still to be deleted at Anthropic. */
	tick(): Promise<void>;
	/** At the start of the server: the notes are brought in step with the pages. */
	sync(): void;
	runNow(): Promise<RunNow>;
	last(): MemoryRun | null;
	/** Set while a request neod could not delete may still be stored at Anthropic. */
	mayBeStoredUntil(): number | null;
	/** Cancels what is out and applies nothing of it. */
	stop(): Promise<void>;
	/** Something of these projects is being deleted: nothing that was sent is applied, and it goes at Anthropic. */
	without(projects: string[]): Promise<void>;
	attention(): AttentionItem[];
}

type Run = typeof memoryRun.$inferSelect;
type Request = typeof memoryRunRequest.$inferSelect;
type Outcome = "written" | "discarded" | "failed";

interface Prepared {
	id: string;
	project: string;
	input: WriteInput;
	next: { at: number; fact: string } | null;
	params: PageRequest;
	worstMicros: number;
}

/** The owner's paragraphs of one page against a project's new facts. */
interface Check {
	id: string;
	project: string;
	page: string;
	mine: { n: number; hash: string }[];
	facts: WriteInput["facts"];
	params: PageRequest;
	worstMicros: number;
}

/** How much of the owner's words one check takes. */
const MINE_PARAGRAPHS = 60;
const MINE_CHARS = 16_000;

const ACTIVE = ["collecting", "submitting", "waiting", "applying"] as const;
const ENDED = ["done", "failed", "stopped"] as const;

export function createCurator(deps: CuratorDeps): Curator {
	const { db, clock, batches, pages, facts, section } = deps;
	const flags = createFlags({
		db,
		clock,
		facts,
		pages,
		store: deps.store,
	});
	const log = (message: string, error: unknown) =>
		deps.log?.(message, {
			code:
				error instanceof BatchError
					? error.code
					: error instanceof Error
						? error.name
						: "unknown",
		});

	// one thing at a time: a tick, a click and a deletion never work on the same run side by side
	let chain: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const next = chain.then(task, task);
		chain = next.catch(() => {});
		return next;
	};
	let polledAt = 0;

	const read = (key: string): unknown =>
		db.select().from(setting).where(eq(setting.key, key)).get()?.value;
	const write = (key: string, value: unknown) =>
		db
			.insert(setting)
			.values({ key, value, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: clock() },
			})
			.run();
	const forget = (key: string) =>
		db.delete(setting).where(eq(setting.key, key)).run();

	const update = (id: string, set: Partial<Run>) =>
		db.update(memoryRun).set(set).where(eq(memoryRun.id, id)).run();
	const active = (): Run | undefined =>
		db
			.select()
			.from(memoryRun)
			.where(inArray(memoryRun.state, [...ACTIVE]))
			.get();
	const open = (run: string): Request[] =>
		db
			.select()
			.from(memoryRunRequest)
			.where(
				and(
					eq(memoryRunRequest.runId, run),
					isNull(memoryRunRequest.appliedAt),
				),
			)
			.all();

	/** neod could not see to it that this run's batch is deleted. */
	function keptThere(run: Run): void {
		const noted = read(STORED_KEY);
		write(
			STORED_KEY,
			Math.max(
				typeof noted === "number" ? noted : 0,
				run.startedAt + STORED_MS,
			),
		);
	}

	/** `n` counts nights, not runs. */
	function failing(projects: (string | null)[], ok: boolean): void {
		const now = Failing.safeParse(read(FAILING_KEY));
		const found = now.success ? now.data : {};
		const day = new Date(clock()).toISOString().slice(0, 10);
		for (const project of projects) {
			if (project === null) continue;
			const had = found[project];
			if (ok) delete found[project];
			else if (had?.day !== day) found[project] = { n: (had?.n ?? 0) + 1, day };
		}
		write(FAILING_KEY, found);
	}

	function fail(run: Run, reason: MemoryRunReason): void {
		update(run.id, { state: "failed", endedAt: clock(), reason });
		failing(
			open(run.id).map((row) => row.projectId),
			false,
		);
	}

	const pagesOf = (project: string) => {
		const own = pages.own(project);
		return [
			...new Set([
				...pages.paragraphs({ project }).map((p) => p.page),
				...(own ? [own.id] : []),
			]),
		];
	};
	const took = (project: string) => {
		const own = pages.own(project);
		return ownerTook({ pages, store: deps.store }, [
			...new Set([...pages.pagesWith(project), ...(own ? [own.id] : [])]),
		]);
	};

	/** Whether the computer a fact came from may still give it. */
	const goesFrom = (project: string, fact: MemoryFact) => {
		const device = factDevice(fact);
		return device === undefined || deps.allowedFrom(project, device);
	};
	/**
	 * A block the owner took over is words of the project it came from: it goes only while that one may be sent, and every
	 * computer behind what it was made from may still give that. Where this cannot be told, it stays home.
	 */
	const mayBeSent = (from: ReadonlySet<string>, to: string) =>
		[...from].every((id) => {
			const project = pages.origin(id);
			if (project === null || !deps.allowed(project)) return false;
			// words of a project kept to itself go into its own request only
			if (project !== to && isApart(db, project)) return false;
			const rests = pages.restsOn(id);
			return (
				rests.length > 0 &&
				rests.every((factId) => {
					const fact = facts.get(factId)?.fact;
					return !!fact && goesFrom(project, fact);
				})
			);
		});

	const sync = (ids: Iterable<string>) => {
		for (const id of ids)
			try {
				syncPage({ pages, store: deps.store, editor: deps.editor }, id);
			} catch (error) {
				log("memory: a page could not be brought in step", error);
			}
	};

	const collectDeps = (): CollectDeps => ({
		allowed: deps.allowed,
		apart: (project) => isApart(db, project),
		allowedFrom: deps.allowedFrom,
		facts,
		pages,
		note: section.note,
		rules: section.rules,
		zone: deps.zone?.(),
		now: clock(),
	});

	/** Whether the owner put all of Memory's notes in the trash: then nothing is written. */
	const putAway = () => {
		const root = section.ids()?.root;
		return (
			root !== undefined &&
			deps.store.get(root) !== undefined &&
			section.note(root) === null
		);
	};

	/**
	 * A place later than now was left by a clock that was ahead, and nothing made since would come after it. It goes back
	 * to the last place a night reached that the clock has passed, or to the start.
	 */
	function setBack(now: number): void {
		const ahead = db
			.select()
			.from(memoryPageCursor)
			.where(gt(memoryPageCursor.at, now))
			.all();
		for (const { projectId } of ahead) {
			const last = db
				.select({
					at: memoryRunRequest.cursorAt,
					fact: memoryRunRequest.cursorFact,
				})
				.from(memoryRunRequest)
				.where(
					and(
						eq(memoryRunRequest.projectId, projectId),
						isNotNull(memoryRunRequest.appliedAt),
						lte(memoryRunRequest.cursorAt, now),
					),
				)
				.orderBy(desc(memoryRunRequest.cursorAt))
				.limit(1)
				.get();
			const here = eq(memoryPageCursor.projectId, projectId);
			if (last?.at != null && last.fact !== null)
				db.update(memoryPageCursor)
					.set({ at: last.at, factId: last.fact })
					.where(here)
					.run();
			else db.delete(memoryPageCursor).where(here).run();
		}
	}

	function prepare(model: string): Prepared[] {
		setBack(clock());
		const cursors = new Map(
			db
				.select()
				.from(memoryPageCursor)
				.all()
				.map((row) => [row.projectId, { at: row.at, fact: row.factId }]),
		);
		const projects = db
			.select({ id: memoryProject.id })
			.from(memoryProject)
			.all()
			.map((row) => row.id)
			.filter(deps.allowed)
			// the one read longest ago first, so that what does not fit the limit has its turn
			.sort((a, b) => (cursors.get(a)?.at ?? 0) - (cursors.get(b)?.at ?? 0));
		const from = collectDeps();
		return projects.flatMap((project) => {
			const found = collectWrite(
				from,
				project,
				cursors.get(project) ?? null,
				took(project),
			);
			if (!found) return [];
			const params = writeRequest(found.input, model);
			return [
				{
					id: `p_${randomBytes(12).toString("hex")}`,
					project,
					input: found.input,
					next: found.next,
					params,
					worstMicros: worstCaseMicros(model, params),
				},
			];
		});
	}

	/** The owner's words of a page, up to the limit, numbered from 1. */
	function mineOf(noteId: string, to: string) {
		let left = MINE_CHARS;
		return ownParagraphs(readBlocks(deps.store, noteId))
			.filter((own) => mayBeSent(own.from, to))
			.slice(0, MINE_PARAGRAPHS)
			.filter((own) => {
				left -= own.text.length;
				return left >= 0;
			})
			.map((own, i) => ({ n: i + 1, ...own }));
	}

	/**
	 * With the owner's tick: for every page of a project that gets new facts written, the owner's own paragraphs against
	 * those facts. The words stay home where a page is put away, or was made by a project that may not be sent now.
	 */
	function prepareChecks(writes: Prepared[], model: string): Check[] {
		if (!deps.settings().checkMine) return [];
		return writes.flatMap((write) =>
			pagesOf(write.project).flatMap((id) => {
				const page = pages.page(id);
				if (!page || page.goneAt !== null || !section.note(page.noteId))
					return [];
				const maker = page.kind === "topic" ? page.madeBy : null;
				if (
					maker !== null &&
					maker !== write.project &&
					(!deps.allowed(maker) || isApart(db, maker))
				)
					return [];
				const mine = mineOf(page.noteId, write.project);
				const request = checkRequest(mine, write.input.facts, model);
				if (mine.length === 0 || request.sent.facts.length === 0) return [];
				return [
					{
						id: `c_${randomBytes(12).toString("hex")}`,
						project: write.project,
						page: id,
						mine,
						facts: write.input.facts.filter((fact) =>
							request.sent.facts.includes(fact.n),
						),
						params: request.params,
						worstMicros: worstCaseMicros(model, request.params),
					},
				];
			}),
		);
	}

	/** The run and what is needed to read its answers, before anything leaves. */
	function record(
		requests: Prepared[],
		checks: Check[],
		model: MemoryPageSettings["model"],
	): Run {
		const run: Run = {
			id: randomUUID(),
			state: "submitting",
			startedAt: clock(),
			endedAt: null,
			pages: 0,
			paragraphs: 0,
			costMicros: 0,
			reason: null,
			batchId: null,
			batchRemovedAt: null,
		};
		db.transaction(() => {
			db.insert(memoryRun).values(run).run();
			for (const request of requests) {
				db.insert(memoryRunRequest)
					.values({
						customId: request.id,
						runId: run.id,
						kind: "write",
						projectId: request.project,
						// an older name, so that the neod before can still price a batch that is out when it is gone back to
						model: storedModelName(model),
						worstMicros: request.worstMicros,
						cursorAt: request.next?.at ?? null,
						cursorFact: request.next?.fact ?? null,
					})
					.run();
				const { input } = request;
				const source = (
					kind: typeof memoryRunSource.$inferInsert.kind,
					n: number,
					ref: string,
					more: { version?: number; mark?: string } = {},
				) =>
					db
						.insert(memoryRunSource)
						.values({ customId: request.id, kind, n, ref, ...more })
						.run();
				for (const fact of input.facts)
					source("fact", fact.n, fact.id, { mark: asSent(fact) });
				for (const p of input.paragraphs)
					source("paragraph", p.n, p.id, { version: p.version });
				for (const page of input.pages)
					source(
						"page",
						page.n,
						page.id ?? "",
						page.renamable ? { mark: "r" } : {},
					);
				input.forget.forEach((item, n) => {
					source("forget", n, item.id, { mark: item.mark });
				});
				input.again.forEach((id, n) => {
					source("again", n, id);
				});
			}
			for (const check of checks) {
				db.insert(memoryRunRequest)
					.values({
						customId: check.id,
						runId: run.id,
						kind: "check",
						projectId: check.project,
						pageId: check.page,
						model: storedModelName(model),
						worstMicros: check.worstMicros,
					})
					.run();
				const source = (
					kind: "mine" | "fact",
					n: number,
					ref: string,
					mark?: string,
				) =>
					db
						.insert(memoryRunSource)
						.values({ customId: check.id, kind, n, ref, mark })
						.run();
				// a hash, never the words
				for (const own of check.mine) source("mine", own.n, own.hash);
				for (const fact of check.facts)
					source("fact", fact.n, fact.id, asSent(fact));
			}
		});
		return run;
	}

	const settled = (state: "failed", reason: "no-key" | "limit") =>
		db
			.insert(memoryRun)
			.values({
				id: randomUUID(),
				state,
				startedAt: clock(),
				endedAt: clock(),
				reason,
			})
			.run();

	async function begin(): Promise<RunNow> {
		if (putAway()) return "nothing";
		const { model, limitUsd } = deps.settings();
		flags.tidy();
		const requests = prepare(model);
		if (requests.length === 0) return "nothing";
		const budget = pagesBudget({
			db,
			usage: deps.usage,
			limitUsd,
			now: clock(),
		});
		const { send } = fit(budget, requests);
		if (send.length === 0) {
			settled("failed", "limit");
			return "limit";
		}
		// only beside a write that goes, and only with what the limit leaves after those
		const { send: checks } = fit(
			send.reduce((left, request) => left - request.worstMicros, budget),
			prepareChecks(send, model),
		);
		const run = record(send, checks, model);
		try {
			const batch = await batches.submit(
				[...send, ...checks].map(({ id, params }) => ({ id, params })),
				() =>
					[...send, ...checks].every((request) =>
						deps.allowed(request.project),
					),
			);
			update(run.id, { state: "waiting", batchId: batch });
			polledAt = clock();
			return "started";
		} catch (error) {
			log("memory: the pages could not be sent", error);
			// it may be there all the same: looked for at the next tick
			if (!(error instanceof BatchError) || error.mayHaveRun) return "started";
			// nothing of it is out: nothing to count, nothing to delete
			const reason = error.code === "no-key" ? "no-key" : "api";
			db.transaction(() => {
				// held back by neod itself: no failure of the project's
				if (reason === "api" && error.code !== "held")
					failing(
						send.map((request) => request.project),
						false,
					);
				db.update(memoryRunRequest)
					.set({ appliedAt: clock() })
					.where(eq(memoryRunRequest.runId, run.id))
					.run();
				update(run.id, {
					state: "failed",
					endedAt: clock(),
					reason,
					batchRemovedAt: clock(),
				});
			});
			return reason === "no-key" ? "no-key" : "started";
		}
	}

	/**
	 * The batch of a run whose id never came: an ended one whose results hold an id of this run. "wait": one that is not
	 * ended yet may be it.
	 */
	async function identify(run: Run): Promise<string | "wait" | null> {
		const ours = new Set(
			db
				.select({ id: memoryRunRequest.customId })
				.from(memoryRunRequest)
				.where(eq(memoryRunRequest.runId, run.id))
				.all()
				.map((row) => row.id),
		);
		// batches of other runs, and those of sorting in, are none of this one
		const known = new Set([
			...db
				.select({ id: memoryRun.batchId })
				.from(memoryRun)
				.all()
				.map((row) => row.id),
			...db
				.select({ batch: memorySortRun.batch })
				.from(memorySortRun)
				.all()
				.map((row) => row.batch?.id ?? null),
		]);
		const late = clock() - run.startedAt > LOOK_MS;
		const found = (
			await batches.since(Math.min(run.startedAt, clock()))
		).filter((c) => !known.has(c.batch));
		for (const { batch, ended } of found) {
			if (!ended) continue;
			try {
				for await (const result of batches.results(batch))
					if (ours.has(result.id)) return batch;
			} catch (error) {
				if (!(error instanceof BatchError && error.code === "gone"))
					throw error;
			}
		}
		return !late && found.some((c) => !c.ended) ? "wait" : null;
	}

	/** Null: what was sent is not what is there now, and the answer is thrown away. */
	function sentOf(row: Request, project: string): WriteSent | null {
		const sources = db
			.select()
			.from(memoryRunSource)
			.where(eq(memoryRunSource.customId, row.customId))
			.all()
			.sort((a, b) => a.n - b.n);
		const of = (kind: (typeof sources)[number]["kind"]) =>
			sources.filter((s) => s.kind === kind);
		const goes = (fact: MemoryFact) => goesFrom(project, fact);

		const sent: WriteSent = {
			facts: [],
			paragraphs: [],
			removed: [],
			pages: [],
			forget: of("forget").map((s) => ({ id: s.ref, mark: s.mark ?? "" })),
			again: of("again").map((s) => s.ref),
		};
		// the model may have written what any fact of the request said, named as a source or not
		for (const { n, ref, mark } of of("fact")) {
			const fact = facts.get(ref)?.fact;
			if (
				!fact ||
				fact.state === "wrong" ||
				heldBack(fact) ||
				!goes(fact) ||
				// reworded since: the answer may say what it said before
				mark !== saidNow(fact)
			)
				return null;
			sent.facts.push({ n, id: ref, level: fact.level, state: fact.state });
		}
		const numbers = new Map<string, number>();
		for (const { n, ref, mark } of of("page")) {
			const page = ref ? pages.page(ref) : null;
			// kept to itself since the request was made: its words go onto no page another made, and none go onto its own
			if (
				page?.kind === "topic" &&
				page.madeBy !== project &&
				(isApart(db, project) ||
					(page.madeBy !== null && isApart(db, page.madeBy)))
			)
				return null;
			const note = page ? section.note(page.noteId) : null;
			if (ref) numbers.set(ref, n);
			sent.pages.push({
				n,
				id: ref || null,
				title: note ? outgoing(note.title) : null,
				renamable: mark === "r" && note !== null,
			});
		}
		const taken = new Set(took(project));
		const now = new Map(
			pages.paragraphs({ project }).map((p) => [p.id, p] as const),
		);
		for (const { n, ref, version } of of("paragraph")) {
			// one that is not what was sent: a rewrite of it would be lost with what is new in it
			const paragraph = now.get(ref);
			const page = paragraph && numbers.get(paragraph.page);
			if (
				!paragraph ||
				page === undefined ||
				paragraph.version !== version ||
				taken.has(ref)
			)
				return null;
			sent.paragraphs.push({ n, id: ref, page, version: paragraph.version });
		}
		sent.removed = pages
			.takenOff({ project })
			.map((paragraph) => outgoing(paragraph.text));
		return sent;
	}

	const answerOf = (result: BatchResult): unknown => {
		if (!("message" in result) || result.message.stop_reason !== "end_turn")
			return undefined;
		try {
			return JSON.parse(
				result.message.content
					.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
					.join(""),
			);
		} catch {
			return undefined;
		}
	};

	/** The model an answer is priced by: the one that answered, else the one asked for. Undefined: no price for either. */
	const pricedAs = (row: Request, message: { model: string }) =>
		[message.model, currentModelName(row.model)].find(knownModel);

	const costOf = (run: Run, row: Request, result: BatchResult) =>
		"message" in result
			? deps.usage.recordPages(
					pricedAs(row, result.message) ?? result.message.model,
					usageFromMessage(result.message),
					run.id,
					// without a price, the most the request can have cost stays counted
					row.worstMicros,
				).costMicros
			: 0;
	const unpriced = (row: Request, result: BatchResult) =>
		"message" in result && pricedAs(row, result.message) === undefined;

	function done(
		run: Run,
		row: Request,
		cost: number,
		written: { pages: number; paragraphs: number },
	): void {
		db.update(memoryRunRequest)
			.set({ appliedAt: clock() })
			.where(eq(memoryRunRequest.customId, row.customId))
			.run();
		db.update(memoryRun)
			.set({
				costMicros: sql`${memoryRun.costMicros} + ${cost}`,
				pages: sql`${memoryRun.pages} + ${written.pages}`,
				paragraphs: sql`${memoryRun.paragraphs} + ${written.paragraphs}`,
			})
			.where(eq(memoryRun.id, run.id))
			.run();
	}

	/**
	 * A night that would take out more than half of what is shown of a project, and at least four paragraphs, takes none
	 * out: a fact that says to do so would else empty the pages. The rest is applied, and the weekly check's list says so.
	 */
	function guarded(changes: PageChange[], project: string): PageChange[] {
		const drops = changes.filter((c) => c.type === "drop").length;
		const shown = pages
			.paragraphs({ project })
			.filter((p) => !pages.offByOwner(p.id)).length;
		if (drops < HELD_FROM || drops * 2 <= shown) return changes;
		noteHeldDrops(db, project, drops, clock());
		return changes.filter((c) => c.type !== "drop");
	}

	/** One answer, with its cursor and its cost, or nothing of it. */
	function settle(
		run: Run,
		row: Request,
		result: BatchResult,
		touched: Set<string>,
	): Outcome {
		const nothing = { pages: 0, paragraphs: 0 };
		const project = row.projectId;
		try {
			const outcome = db.transaction((): Outcome => {
				const cost = costOf(run, row, result);
				if (project === null || !deps.allowed(project)) {
					done(run, row, cost, nothing);
					return "discarded";
				}
				const answer = unpriced(row, result) ? undefined : answerOf(result);
				const sent = answer === undefined ? null : sentOf(row, project);
				if (answer === undefined || !sent) {
					done(run, row, cost, nothing);
					return answer === undefined ? "failed" : "discarded";
				}
				const changes = guarded(acceptWrite(sent, answer, project), project);
				const changed = section.apply(changes, run.id);
				for (const id of changed) touched.add(id);
				if (row.cursorAt !== null && row.cursorFact !== null) {
					const at = { at: row.cursorAt, factId: row.cursorFact };
					db.insert(memoryPageCursor)
						.values({ projectId: project, ...at })
						.onConflictDoUpdate({
							target: memoryPageCursor.projectId,
							set: at,
						})
						.run();
				}
				done(run, row, cost, {
					pages: changed.length,
					paragraphs: changes.filter(
						(c) => c.type === "add" || c.type === "rewrite",
					).length,
				});
				return "written";
			});
			// pages made for this answer are there now
			section.told();
			return outcome;
		} catch (error) {
			log("memory: an answer could not be applied", error);
			db.transaction(() => done(run, row, costOf(run, row, result), nothing));
			return "failed";
		}
	}

	/** A check's answer: numbers only. What it names is looked at again before it is kept. */
	function checked(
		run: Run,
		row: Request,
		result: BatchResult,
		discard: boolean,
	): void {
		db.transaction(() => {
			const cost = costOf(run, row, result);
			const answer = answerOf(result);
			const { projectId: project, pageId: page } = row;
			if (
				!discard &&
				answer !== undefined &&
				project !== null &&
				page !== null &&
				deps.allowed(project) &&
				deps.settings().checkMine
			) {
				const sources = db
					.select()
					.from(memoryRunSource)
					.where(eq(memoryRunSource.customId, row.customId))
					.all();
				const of = (kind: "mine" | "fact") =>
					new Map(
						sources.filter((s) => s.kind === kind).map((s) => [s.n, s.ref]),
					);
				const mine = of("mine");
				const named = new Map(
					sources.flatMap((s) => {
						const fact = s.kind === "fact" ? facts.get(s.ref)?.fact : undefined;
						return fact && s.mark === saidNow(fact) ? [[s.n, s.ref]] : [];
					}),
				);
				const sent = { mine: [...mine.keys()], facts: [...named.keys()] };
				for (const found of acceptCheck(sent, answer))
					flags.add({
						page,
						project,
						textHash: mine.get(found.paragraph) as string,
						fact: named.get(found.fact) as string,
					});
			}
			done(run, row, cost, { pages: 0, paragraphs: 0 });
		});
	}

	async function resultsOf(batch: string): Promise<Map<string, BatchResult>> {
		const results = new Map<string, BatchResult>();
		for await (const result of batches.results(batch))
			results.set(result.id, result);
		return results;
	}

	async function apply(run: Run): Promise<void> {
		if (!run.batchId) return fail(run, "api");
		let results: Map<string, BatchResult>;
		try {
			results = await resultsOf(run.batchId);
		} catch (error) {
			if (!(error instanceof BatchError && error.code === "gone")) throw error;
			keptThere(run);
			update(run.id, { batchRemovedAt: clock() });
			return fail(run, "gone");
		}
		const touched = new Set<string>();
		const outcomes: Outcome[] = [];
		const failures: string[] = [];
		for (const row of open(run.id)) {
			const result = results.get(row.customId);
			if (!result) continue;
			// a check says nothing about whether the pages could be written
			if (row.kind === "check") {
				checked(run, row, result, unpriced(row, result));
				continue;
			}
			const outcome = settle(run, row, result, touched);
			outcomes.push(outcome);
			if (outcome === "discarded") continue;
			failing([row.projectId], outcome === "written");
			if (outcome === "failed")
				failures.push(
					"failed" in result
						? result.failed
						: unpriced(row, result)
							? "model"
							: (result.message.stop_reason ?? "api"),
				);
		}
		const none = failures.length > 0 && !outcomes.some((o) => o !== "failed");
		update(run.id, {
			state: none ? "failed" : "done",
			endedAt: clock(),
			reason: !none
				? null
				: failures.every((f) => f === "expired")
					? "expired"
					: failures.includes("model")
						? "model"
						: failures.includes("refusal")
							? "refused"
							: "api",
		});
		sync(touched);
	}

	/** What a batch that nothing is applied of has cost. */
	async function account(run: Run): Promise<void> {
		const rows = open(run.id);
		if (rows.length === 0 || !run.batchId) return;
		const results = await resultsOf(run.batchId);
		db.transaction(() => {
			for (const row of rows) {
				const result = results.get(row.customId);
				if (result)
					done(run, row, costOf(run, row, result), {
						pages: 0,
						paragraphs: 0,
					});
			}
		});
	}

	/** Cancels, waits for the end and deletes what ended runs still have at Anthropic; over restarts. */
	async function cleanup(): Promise<void> {
		if (!deps.keyed()) return;
		const left = db
			.select()
			.from(memoryRun)
			.where(
				and(
					inArray(memoryRun.state, [...ENDED]),
					isNull(memoryRun.batchRemovedAt),
				),
			)
			.all();
		for (const run of left)
			try {
				let batch = run.batchId;
				if (!batch) {
					// a run that asked for no batch has no request
					const found = open(run.id).length > 0 ? await identify(run) : null;
					if (found === "wait") continue;
					if (found === null) {
						if (open(run.id).length > 0) keptThere(run);
						update(run.id, { batchRemovedAt: clock() });
						continue;
					}
					batch = found;
					update(run.id, { batchId: batch });
				}
				const status = await batches.status(batch);
				if (status === "canceling") continue;
				if (status === "in_progress") {
					await batches.cancel(batch);
					continue;
				}
				if (status === "ended") {
					await account({ ...run, batchId: batch });
					await batches.remove(batch);
				}
				// not there for this key, which is no proof that it is nowhere
				if (status === "gone") keptThere(run);
				update(run.id, { batchRemovedAt: clock() });
			} catch (error) {
				log("memory: a batch is still to be deleted", error);
			}
	}

	async function advance(run: Run): Promise<void> {
		if (run.state === "collecting") return fail(run, "api");
		if (run.state === "submitting") {
			const found = await identify(run);
			if (found === "wait") return;
			if (found === null) {
				// what it may have cost stays counted: its requests are not settled
				keptThere(run);
				update(run.id, { batchRemovedAt: clock() });
				return fail(run, "api");
			}
			update(run.id, { state: "applying", batchId: found });
			return apply({ ...run, batchId: found });
		}
		if (run.state === "waiting") {
			if (!run.batchId) return fail(run, "api");
			// a clock that went back counts as long ago
			if (clock() >= polledAt && clock() - polledAt < PAGE_POLL_MS) return;
			polledAt = clock();
			const status = await batches.status(run.batchId);
			if (status === "gone") {
				keptThere(run);
				update(run.id, { batchRemovedAt: clock() });
				return fail(run, "gone");
			}
			if (status !== "ended") return;
			update(run.id, { state: "applying" });
		}
		return apply(run);
	}

	function halt(): void {
		const run = active();
		if (run) update(run.id, { state: "stopped", endedAt: clock() });
	}

	/** The run's time has come since the last one was looked after. */
	function due(): boolean {
		const now = clock();
		const from = read(FROM_KEY);
		if (typeof from !== "number" || from > now) {
			// switched on just now, or the clock was ahead: the first run is at its next time
			write(FROM_KEY, now);
			return false;
		}
		const planned = lastPlanned(
			now,
			deps.settings().at,
			[],
			deps.serverZone ?? hostZone(),
		);
		if (planned === null || planned <= from) return false;
		write(FROM_KEY, now);
		return now - planned <= LATE_MS;
	}

	async function turn(): Promise<void> {
		if (!deps.settings().on) {
			forget(FROM_KEY);
			halt();
			return cleanup();
		}
		if (!deps.ready()) return;
		if (!deps.keyed()) {
			halt();
			if (due()) settled("failed", "no-key");
			return;
		}
		await cleanup();
		const run = active();
		if (run) {
			await advance(run);
			return cleanup();
		}
		if (due()) await begin();
	}

	return {
		tick: () =>
			serial(turn).catch((error) => log("memory: the page run stopped", error)),

		sync() {
			sync(pages.rows().map((page) => page.id));
		},

		runNow: () =>
			serial(async () => {
				if (!deps.settings().on) return "off" as const;
				if (!deps.keyed()) return "no-key" as const;
				if (!deps.ready() || active()) return "busy" as const;
				return begin();
			}),

		last: () => readRuns(db, 1)[0] ?? null,

		mayBeStoredUntil() {
			const noted = read(STORED_KEY);
			let until = typeof noted === "number" ? noted : 0;
			// with no key, what is still to be deleted stays
			if (!deps.keyed())
				for (const run of db
					.select()
					.from(memoryRun)
					.where(isNull(memoryRun.batchRemovedAt))
					.all())
					if (run.batchId !== null || open(run.id).length > 0)
						until = Math.max(until, run.startedAt + STORED_MS);
			return until > clock() ? until : null;
		},

		stop: () =>
			serial(async () => {
				halt();
				await cleanup();
			}),

		async without(projects) {
			// The whole run: a title of a deleted project's topic page can be in the request of another project.
			await serial(async () => {
				halt();
				const now = Failing.safeParse(read(FAILING_KEY));
				if (now.success) {
					for (const project of projects) delete now.data[project];
					write(FAILING_KEY, now.data);
				}
			});
			// not waited for: a deletion does not wait for Anthropic to answer
			void serial(cleanup).catch((error) =>
				log("memory: a batch is still to be deleted", error),
			);
		},

		attention() {
			const found = Failing.safeParse(read(FAILING_KEY));
			if (!deps.settings().on || !found.success) return [];
			const count = Object.entries(found.data).filter(
				([project, failed]) => failed.n >= NIGHTS && deps.allowed(project),
			).length;
			if (count === 0) return [];
			return [
				{
					id: "memory-pages-failing",
					level: "warn",
					title: "Memory's pages are not being written",
					detail: `For three nights or more in a row no answer could be used for ${count === 1 ? "one project" : `${count} projects`}. Its new facts are asked again each night.`,
					href: "/memory",
				},
			];
		},
	};
}

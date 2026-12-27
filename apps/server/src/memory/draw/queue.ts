import { randomUUID } from "node:crypto";
import {
	type MemoryFact,
	type MemoryFactSource,
	type MemoryViewRow,
	NEEDS_RETENTION,
	NeoError,
} from "@neo/shared";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { costMicros } from "../../assistant/usage.js";
import type { Db } from "../../db/open.js";
import {
	assistantChat,
	memoryAnswer,
	memoryChatDraw,
	memoryDevice,
	memoryDraw,
	memoryGrant,
	memoryPending,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import { MemoryLater } from "../errors.js";
import { type Facts, factDevice } from "../facts/store.js";
import type { Topics } from "../facts/topics.js";
import type { ImportedDraw, ImportedGroup } from "../import/drawn.js";
import { answersFor, saidByComputer } from "../installation.js";
import { mayWriteFrom } from "../pages/input.js";
import type { RawStore } from "../raw-store.js";
import { notesBy, notesSince } from "../running/settings.js";
import type { AddedNote, RunningNotes } from "../running/store.js";
import { othersIn } from "../search.js";
import { type Accepted, acceptDrawn } from "./accept.js";
import { chatRows } from "./chats.js";
import { DRAW_CHARS, drawCalls } from "./input.js";
import {
	charsOf,
	type DrawModel,
	type Still,
	worstCaseMicros,
} from "./model.js";
import { acceptNotes, type Summary } from "./notes.js";
import type { Pending, PendingSession } from "./pending.js";
import { addOlder, readDrawSettings } from "./settings.js";
import type { DrawCall, DrawRow, KnownFact } from "./types.js";

// Which session is drawn when. A stored session is due 20 quiet minutes after its last delivery, and only while its folder
// is answered Yes, its project is not blocked and drawing is switched on. A waiting "Only facts" session is drawn the same
// way, and its text is deleted afterwards, at the latest after a day. One at a time, the newest first. Everything of a
// session is stored together with how far it was read, so a crash draws it again and nothing twice.

export const QUIET_MS = 20 * 60_000;
const ROUND_MS = 60_000;
/** After the first, second and third failure; after the fourth the session is set aside. */
const RETRY_MS = [5 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
export const SET_ASIDE = RETRY_MS.length + 1;
/** So many failures in a row, over all sessions, stop all drawing for a while. */
const FAILURES = 3;
const PAUSE_MS = 60 * 60_000;
/** How often a model that the account's data retention refuses is asked again: it cannot change by itself. */
const REFUSED_MS = 24 * 60 * 60_000;
const KNOWN_MAX = 60;
/** Of what is new, what the closest known facts are looked for with: its end. */
const NEAR_CHARS = 1000;
/** What an answer is guessed to be for an estimate, in tokens. */
const GUESSED_OUTPUT = 1000;
/** Kept free in a call of imported notes, for what stands around the rows. */
const AROUND = 500;
/** How long the text of an "Only facts" session may wait. */
export const PENDING_MS = 24 * 60 * 60_000;
/** Waiting text above this, of one session or of all, is drawn without waiting for quiet. */
const PENDING_ONE_BYTES = 8 * 1024 * 1024;
const PENDING_ALL_BYTES = 256 * 1024 * 1024;

export interface DrawStatus {
	/** Sessions with rows that are still to be drawn. */
	waiting: number;
	/** Sessions given up after several failures; `retry` or `tryNow` takes one again. */
	setAside: number;
	/** "Only facts" sessions whose text went without facts. */
	lost: number;
	failing: boolean;
	/** Something waits that no longer fits the month's limit. */
	overLimit: boolean;
	/** Since when calls fail; null while they do not. */
	failingSince: number | null;
	/** The account keeps too little for the model: nothing is sent before this time, unless the model changes. */
	refusedUntil: number | null;
	lastAt: number | null;
}

export interface Older {
	project: string;
	/** Sessions from before the switch that are not drawn. */
	sessions: number;
	/** How many of them wait to be drawn. */
	queued: number;
}

export interface SetAside {
	session: string;
	project: string;
	title: string;
	lastAt: number;
}

export interface WaitingText {
	id: string;
	project: string;
	device: string;
	/** Its text is deleted a day after this. */
	since: number;
	rows: number;
	setAside: boolean;
}

export interface DrawQueue {
	/** Rows of a session arrived. */
	delivered(session: string, interactive: boolean): void;
	start(): void;
	stop(): void;
	/** Deletes what has waited too long and draws what is due. One round at a time. */
	tick(): Promise<void>;
	/** What drawing a project's older sessions would cost; nothing is sent. */
	estimate(
		project: string,
	): Promise<{ sessions: number; estimatedUsd: number; atMostUsd: number }>;
	/** Takes a project's older sessions in too. Returns how many. Throws `NeoError` while drawing is off. */
	older(project: string): number;
	status(): DrawStatus;
	/** Whether nothing can be drawn now: paused after failures, or refused for the account's data retention. */
	failing(): boolean;
	setAside(): SetAside[];
	/** Takes a session that was set aside again. */
	retry(session: string): void;
	/** Takes all of them again, and ends a pause after failures. */
	retryAll(): void;
	/** Forgets a refusal for data retention: the owner asked to try again. */
	lift(): void;
	/** By project; nothing while drawing is off. */
	olderList(): Older[];
	/** The "Only facts" sessions whose text waits. */
	pendingList(): WaitingText[];
	/** Draws a waiting one now. Throws `NeoError` with the reason when it cannot. */
	tryNow(id: string): Promise<void>;
	/** What drawing facts from the imported notes would read and cost, and how far a run is; nothing is sent. */
	imported(): {
		running: boolean;
		failed: boolean;
		overLimit: boolean;
		notes: number;
		summaries: number;
		kept: number;
		estimatedUsd: number;
		facts: number;
		at: number;
	};
	/** Draws what was imported up to `upto`, once. Throws `NeoError` while drawing is off. */
	drawImported(upto: number): void;
	/** No further call is made for imported notes; what was drawn stays. */
	stopImported(): void;
}

export interface DrawQueueDeps {
	db: Db;
	raw: Pick<RawStore, "read">;
	facts: Facts;
	model: DrawModel;
	clock: () => number;
	/** What waits of "Only facts" sessions. */
	pending?: Pending;
	/** Where the running notes go when neod writes them, in the same call; without it none are asked for. */
	running?: Pick<RunningNotes, "add" | "ofSession">;
	/** The notes imported from claude-mem; without it none are drawn from. */
	imported?: ImportedDraw;
	/** Topics drawn facts are put on; without it none are named. */
	topics?: Pick<Topics, "names" | "assign">;
	/** The projects the computer that wrote rows of a project may see: whose topic names its call may hold. */
	sight?: (device: string, project: string | null) => string[];
	/** The projects that may be sent at all: whose topic names a chat's call may hold. */
	sendable?: () => string[];
	/** The facts of a project closest to some words; without it the newest alone are known. */
	closest?: (project: string, words: string) => Promise<string[]>;
	/** False while what was deleted may not be applied: nothing is sent then. */
	open?: () => boolean;
	/** What was noted as deleted, whether or not its rows are gone yet. */
	deleted?: () => { projects: Set<string>; sessions: Set<string> };
	log?: (message: string, detail?: Record<string, unknown>) => void;
	quietMs?: number;
}

/** Where a chat stands: the time up to which its messages were drawn, and what failed. */
const chatColumns = {
	id: assistantChat.id,
	updatedAt: assistantChat.updatedAt,
	upto: sql<number>`coalesce(${memoryChatDraw.uptoAt}, 0)`,
	attempts: sql<number>`coalesce(${memoryChatDraw.attempts}, 0)`,
	nextAt: memoryChatDraw.nextAt,
};

const columns = {
	id: memorySession.id,
	projectId: memorySession.projectId,
	deviceId: memorySession.deviceId,
	title: memorySession.title,
	rows: memorySession.rows,
	lastAt: memorySession.lastAt,
	upto: sql<number>`coalesce(${memoryDraw.upto}, 0)`,
	interactive: sql<number>`coalesce(${memoryDraw.interactive}, 1)`,
	attempts: sql<number>`coalesce(${memoryDraw.attempts}, 0)`,
	nextAt: memoryDraw.nextAt,
};

type Known = (KnownFact & { id: string })[];
/** `known`: the list a run's calls are put together from; `now`: the same list as it reads at this moment. */
type Listed = { known: Known; now: () => Known; topics: () => string[] };
/**
 * What the model made of a session's calls; `stop`: no call can be made now; `dear`: not this session's; `skip`: what was
 * decided meanwhile says this one is not sent.
 */
type Asked =
	| { found: Accepted[]; notes: AddedNote[]; summary: Summary | null }
	| { failed: string }
	| { stop: true }
	| { dear: true }
	| { skip: true };

export function createDrawQueue(deps: DrawQueueDeps): DrawQueue {
	const { db, raw, facts, model, clock, pending, imported, log } = deps;
	const quietMs = deps.quietMs ?? QUIET_MS;
	let timer: ReturnType<typeof setInterval> | undefined;
	let round: Promise<void> | undefined;
	let stop = new AbortController();
	let failures = 0;
	let pausedUntil = 0;
	let failingSince: number | null = null;
	let lastAt: number | null = null;
	/** The model and key Anthropic last refused for the account's data retention, and when. */
	let refusal: { model: string; key: string | undefined; at: number } | null =
		null;
	/** Until when nothing is sent; another model, another key or a day ends it. */
	const refusedUntil = () => {
		if (
			refusal &&
			(refusal.model !== readDrawSettings(db).model ||
				refusal.key !== model.keyTag?.() ||
				clock() >= refusal.at + REFUSED_MS)
		)
			refusal = null;
		return refusal ? refusal.at + REFUSED_MS : null;
	};
	/** Whether the last round left a session that did not fit what is left of the month. */
	let overLimit = false;
	/** One session at a time, a round or one asked for by the owner. */
	let tail: Promise<unknown> = Promise.resolve();
	const alone = <T>(task: () => Promise<T>): Promise<T> => {
		const run = tail.then(task);
		tail = run.catch(() => {});
		return run;
	};

	// ------------------------------------------------------------------------------------------------ both kinds

	/** A fact of a computer stays home once that computer no longer says yes to the project; the owner's always goes. */
	const goes = (project: string | null, fact: MemoryFact) => {
		const from = factDevice(fact);
		if (from === undefined) return true;
		return project !== null && mayWriteFrom(db, project, from);
	};

	/** The newest current facts that may be sent, at most `KNOWN_MAX`: one that stays home takes no place. */
	const sendable = (project: string | null, device?: string) => {
		const found: MemoryFact[] = [];
		let cursor: string | undefined;
		do {
			const page = facts.list({
				projects: project === null ? [] : [project],
				everywhere: project === null,
				state: "current",
				device,
				limit: KNOWN_MAX,
				cursor,
			});
			found.push(...page.facts.filter((fact) => goes(project, fact)));
			cursor = page.cursor;
		} while (cursor !== undefined && found.length < KNOWN_MAX);
		return found.slice(0, KNOWN_MAX);
	};

	// A computer writes what is read here, so the call names it only what that computer may see: otherwise its own
	// session could have the model repeat what others sent.
	const knownOf = (
		project: string | null,
		device?: string,
		near: readonly string[] = [],
	): Known => {
		const given =
			device === undefined ||
			project === null ||
			!othersIn(db, project, device) ||
			db
				.select({ id: memoryGrant.projectId })
				.from(memoryGrant)
				.where(
					and(
						eq(memoryGrant.projectId, project),
						eq(memoryGrant.deviceId, device),
					),
				)
				.get() !== undefined;
		const own = given ? undefined : device;
		// half the places are for the facts closest to what is new, the rest for the newest
		const close = near
			.flatMap((id) => {
				const fact = facts.get(id)?.fact;
				return fact &&
					fact.state === "current" &&
					fact.project === project &&
					(own === undefined || factDevice(fact) === own) &&
					goes(project, fact)
					? [fact]
					: [];
			})
			.slice(0, KNOWN_MAX / 2);
		const newest = sendable(project, own)
			.filter((fact) => !close.some((other) => other.id === fact.id))
			.slice(0, KNOWN_MAX - close.length);
		return [...newest, ...close].map((fact, i) => ({
			id: fact.id,
			n: i + 1,
			kind: fact.kind,
			text: fact.text,
		}));
	};

	/** The facts that go along as already known: as listed for this run, and as they read now. */
	const listedFor = (
		project: string | null,
		device?: string,
		near?: readonly string[],
	): Listed => {
		const now = () => knownOf(project, device, near);
		// what the computer that wrote the rows may be told, and nothing where that cannot be said
		const topics = () => {
			// a chat of the Assistant has no computer: it goes by what may be sent
			const sight =
				device === undefined
					? deps.sendable?.()
					: deps.sight?.(device, project);
			return sight === undefined
				? []
				: (deps.topics?.names(project, sight) ?? []);
		};
		return { known: now(), now, topics };
	};

	/** The facts of the project that are closest to what somebody typed or did in these rows. */
	async function nearest(project: string, rows: MemoryViewRow[]) {
		const typed = rows.filter((row) => row.kind === "message");
		const words = (typed.length > 0 ? typed : rows)
			.map((row) => row.text)
			.join("\n")
			.slice(-NEAR_CHARS);
		try {
			return (await deps.closest?.(project, words)) ?? [];
		} catch {
			// no search, no help: the newest alone
			return [];
		}
	}

	const callsOf = (rows: MemoryViewRow[], known: Known, interactive: boolean) =>
		drawCalls(
			rows,
			known.map(({ n, kind, text }) => ({ n, kind, text })),
			{ interactive },
		);

	/** `still`: whether what these calls hold may still go (`Still`); `listed`: the facts they name as known. */
	async function ask(
		calls: DrawCall[],
		still: Still,
		listed: Listed,
		{
			at = () => clock(),
			summaryGone = () => false,
			rowStays = () => true,
		}: {
			/** The time of a row. */
			at?: (row: number | null) => number;
			/** Whether the summary the run started from was deleted since. */
			summaryGone?: () => boolean;
			/** Whether what a row holds is still there, where one row can go without the rest. */
			rowStays?: (row: number) => boolean;
		} = {},
	): Promise<Asked> {
		/** Also not while what was deleted may not be applied. */
		const may = () => deps.open?.() !== false && still();
		// all of them or none: a session that stops halfway would pay for its first call again
		if (calls.length > 0 && !model.affords(calls)) {
			// notes never cost a session its facts: without the room their answers take, it may fit
			const bare = calls.map((call) => ({ ...call, notes: undefined }));
			// too dear for what is left: this session waits, a smaller one may still fit
			if (!calls.some((call) => call.notes) || !model.affords(bare)) {
				overLimit = true;
				return { dear: true };
			}
			calls = bare;
		}
		const found: Accepted[] = [];
		const notes: AddedNote[] = [];
		let summary: Summary | null = null;
		let soFar = calls[0]?.notes?.summary ?? null;
		let gone = false;
		/** A deleted summary goes no further, and neither does what the model has made of it. */
		const forget = () => {
			if (gone || !summaryGone()) return;
			gone = true;
			soFar = null;
			summary = null;
		};
		/** Those of a call's facts that still read as listed, under their numbers: a number names the same fact as before. */
		const standing = (known: KnownFact[]) => {
			if (known.length === 0) return known;
			const now = new Map(listed.now().map((fact) => [fact.id, fact.text]));
			return known.filter(
				(fact) => now.get(listed.known[fact.n - 1]?.id ?? "") === fact.text,
			);
		};
		/**
		 * One call, put together right before it goes: what was deleted, marked wrong or may no longer be read is in no later
		 * request, not in a second try either, and not in one that waited for its turn.
		 */
		const draw = async (built: DrawCall) => {
			for (;;) {
				forget();
				const topics = listed.topics();
				const call = {
					...built,
					rows: built.rows.filter((row) => rowStays(row.number)),
					known: standing(built.known),
					...(topics.length > 0 && { topics }),
					// each call takes in the summary of the one before
					...(built.notes && { notes: { summary: soFar } }),
				};
				// all it was about was deleted meanwhile
				if (call.rows.length === 0 && built.rows.length > 0)
					return { call, result: { ok: false, code: "held" } as const };
				const stands = () =>
					call.rows.every((row) => rowStays(row.number)) &&
					standing(call.known).length === call.known.length &&
					!(call.notes?.summary && !gone && summaryGone());
				const result = await model.draw(
					call,
					(away) => may() && (away || stands()),
					stop.signal,
				);
				const again =
					!result.ok &&
					result.code === "held" &&
					!stop.signal.aborted &&
					may() &&
					!stands();
				if (!again) return { call, result };
			}
		};
		for (const each of calls) {
			let { call, result } = await draw(each);
			if (stop.signal.aborted) return { stop: true };
			// the notes took the room of the answer: notes never cost a session its facts
			if (!result.ok && result.code === "cut" && call.notes) {
				({ call, result } = await draw({ ...each, notes: undefined }));
				if (stop.signal.aborted) return { stop: true };
			}
			if (!result.ok) {
				if (result.code === "held") return { skip: true };
				// no session's failure: nothing can be drawn with this model until a day has passed or it is another one
				if (result.code === "retention") {
					// what was called, which the owner may have changed while it was out
					refusal = {
						model: result.model ?? readDrawSettings(db).model,
						key: result.key,
						at: clock(),
					};
					return { stop: true };
				}
				return ["no-key", "limit", "off"].includes(result.code)
					? { stop: true }
					: { failed: result.code };
			}
			found.push(...acceptDrawn(result.facts, call));
			if (!call.notes) continue;
			const written = acceptNotes(result, call, at);
			notes.push(...written.notes);
			if (written.summary) {
				summary = written.summary;
				soFar = written.summary;
			}
		}
		forget();
		return { found, notes, summary };
	}

	/**
	 * Whether neod writes the notes of this stored session now: the setting says so for its computer, a person typed in it,
	 * and every answer of that computer for the project is Yes, and it still has access.
	 */
	function noted(s: {
		projectId: string;
		deviceId: string;
		interactive: number;
	}) {
		if (!deps.running || !s.interactive) return false;
		if (!notesBy(db, "neod", s.deviceId)) return false;
		const answers = db
			.select({
				answer: memoryAnswer.answer,
				revokedAt: memoryDevice.revokedAt,
			})
			.from(memoryAnswer)
			.innerJoin(memoryDevice, eq(memoryDevice.id, memoryAnswer.deviceId))
			.where(
				and(
					eq(memoryAnswer.projectId, s.projectId),
					eq(memoryAnswer.deviceId, s.deviceId),
				),
			)
			.all();
		return (
			answers.length > 0 &&
			answers.every((a) => a.answer === "yes" && a.revokedAt === null)
		);
	}

	/** The calls, asking for notes too where `noting`, with the summary the session has. */
	const withNotes = (
		calls: DrawCall[],
		noting: boolean,
		session: string,
	): DrawCall[] => {
		if (!noting) return calls;
		const have = deps.running?.ofSession(session).summary;
		const summary = have
			? {
					asked: have.asked,
					done: have.done,
					learned: have.learned,
					next: have.next,
				}
			: null;
		return calls.map((call) => ({ ...call, notes: { summary } }));
	};

	function addAll(
		project: string,
		found: Accepted[],
		known: Known,
		rows: MemoryViewRow[],
		source: (number: number) => MemoryFactSource,
	) {
		for (const fact of found)
			onTopics(
				facts.add({
					project,
					kind: fact.kind,
					text: fact.text,
					quote: fact.quote,
					title: fact.title,
					level: fact.level,
					origin: "session",
					source: source(fact.row),
					happenedAt: rows.find((r) => r.number === fact.row)?.at ?? clock(),
					replaces:
						fact.replaces === null ? null : known[fact.replaces - 1]?.id,
					sameAs: fact.same ? known[fact.same - 1]?.id : null,
					lasting: fact.lasting,
				}),
				fact,
			);
	}

	/** Puts what was taken in on the topics the model named for it. */
	function onTopics(added: ReturnType<Facts["add"]>, drawn: Accepted) {
		if (added.fact && drawn.topics)
			deps.topics?.assign(added.fact.id, drawn.topics, "neod");
	}

	/** Counts a failure; returns when to try again, null when the session is set aside. */
	function failure(id: string, before: number, code: string) {
		const attempts = before + 1;
		const wait = RETRY_MS[attempts - 1];
		if (++failures >= FAILURES) {
			failures = 0;
			pausedUntil = clock() + PAUSE_MS;
			failingSince ??= clock();
		}
		log?.("memory: a session could not be drawn", {
			session: id,
			code,
			attempts,
		});
		return { attempts, nextAt: wait === undefined ? null : clock() + wait };
	}

	function succeeded() {
		failures = 0;
		failingSince = null;
		lastAt = clock();
	}

	/** The owner asked: what failed before is forgotten. */
	function fresh() {
		failures = 0;
		pausedUntil = 0;
		failingSince = null;
		refusal = null;
	}

	// ------------------------------------------------------------------------------------------------ stored sessions

	/** Whether what is kept of a computer's work in a project may go to a model: by every connection of that computer (`installation.ts`). */
	const answersYes = (project: string, device: string) =>
		saidByComputer(db, project, device) === "all" &&
		answersFor(db, project, device).includes("yes");

	/** Sessions with rows to draw whose folder is answered Yes, newest first. */
	function open(id?: string) {
		const gone = deps.deleted?.();
		const seen = new Map<string, boolean>();
		const yes = (project: string, device: string) => {
			const key = `${project} ${device}`;
			const known = seen.get(key);
			if (known !== undefined) return known;
			const is = answersYes(project, device);
			seen.set(key, is);
			return is;
		};
		return db
			.select(columns)
			.from(memorySession)
			.innerJoin(memoryProject, eq(memoryProject.id, memorySession.projectId))
			.leftJoin(memoryDraw, eq(memoryDraw.sessionId, memorySession.id))
			.where(
				and(
					eq(memoryProject.blocked, false),
					sql`${memorySession.rows} > coalesce(${memoryDraw.upto}, 0)`,
					id === undefined ? undefined : eq(memorySession.id, id),
				),
			)
			.orderBy(desc(memorySession.lastAt), desc(memorySession.id))
			.all()
			.filter(
				(s) =>
					!gone?.sessions.has(s.id) &&
					!gone?.projects.has(s.projectId) &&
					yes(s.projectId, s.deviceId),
			);
	}
	type Session = ReturnType<typeof open>[number];

	/** What the switch lets through: what ended after it, and the older ones asked for. */
	function allowed() {
		const { on, since, older } = readDrawSettings(db);
		return (s: Session) =>
			on &&
			since !== null &&
			(s.lastAt >= since || older.includes(s.projectId));
	}
	const waiting = () => open().filter(allowed());

	async function rowsOf(s: Session): Promise<MemoryViewRow[]> {
		const rows = await raw.read(
			{ id: s.id, projectId: s.projectId },
			s.upto + 1,
			s.rows - s.upto,
		);
		return rows.map((row, i) => ({ ...row, number: s.upto + 1 + i }));
	}

	function mark(
		session: string,
		values: Partial<typeof memoryDraw.$inferInsert>,
	) {
		db.insert(memoryDraw)
			.values({ sessionId: session, ...values })
			.onConflictDoUpdate({ target: memoryDraw.sessionId, set: values })
			.run();
	}

	const failed = (s: Session, code: string) =>
		mark(s.id, failure(s.id, s.attempts, code));

	/** One stored session. False: no session can be drawn now. */
	async function draw(s: Session): Promise<boolean> {
		let rows: MemoryViewRow[];
		try {
			rows = await rowsOf(s);
		} catch (error) {
			// the NAS is away: later, and no attempt
			if (!(error instanceof MemoryLater)) failed(s, "unreadable");
			return true;
		}
		if (rows.length === 0) return true;
		const listed = listedFor(
			s.projectId,
			s.deviceId,
			await nearest(s.projectId, rows),
		);
		const { known } = listed;
		const noting = noted(s);
		const summaryId = deps.running?.ofSession(s.id).summary?.id;
		// older conversations get no notes: only the rows written since they were switched on are asked about for one
		const from = noting ? notesSince(db, s.deviceId) : 0;
		const older = rows.filter((r) => r.at < from);
		const fresh = rows.filter((r) => r.at >= from);
		const calls = [
			...(older.length > 0 ? callsOf(older, known, !!s.interactive) : []),
			...(fresh.length > 0
				? withNotes(callsOf(fresh, known, !!s.interactive), noting, s.id)
				: []),
		];
		const asked = await ask(
			calls,
			() => open(s.id).length > 0 && (!noting || noted(s)),
			listed,
			{
				at: (number) => rows.find((r) => r.number === number)?.at ?? clock(),
				summaryGone: () =>
					summaryId !== undefined &&
					deps.running?.ofSession(s.id).summary?.id !== summaryId,
			},
		);
		if ("stop" in asked) return false;
		if ("dear" in asked || "skip" in asked) return true;
		if ("failed" in asked) {
			failed(s, asked.failed);
			return true;
		}
		try {
			db.transaction(() => {
				// asked again: what held when the rows were read may not hold now
				if (open(s.id).length === 0) return;
				addAll(s.projectId, asked.found, known, rows, (number) => ({
					type: "session",
					session: s.id,
					number,
					device: s.deviceId,
					stored: true,
				}));
				if (noting && noted(s))
					deps.running?.add(
						{ id: s.id, projectId: s.projectId, deviceId: s.deviceId },
						asked.notes,
						asked.summary
							? { id: randomUUID(), at: clock(), ...asked.summary }
							: undefined,
						"neod",
					);
				mark(s.id, { upto: s.upto + rows.length, attempts: 0 });
			});
		} catch (error) {
			failed(s, (error as Error).name);
			return true;
		}
		succeeded();
		return true;
	}

	// ------------------------------------------------------------------------------------------------ waiting text

	/** Whether a waiting session's folder is still answered Only facts. */
	function wanted(p: PendingSession) {
		const project = db
			.select({ blocked: memoryProject.blocked })
			.from(memoryProject)
			.where(eq(memoryProject.id, p.projectId))
			.get();
		if (project?.blocked !== false) return false;
		if (deps.deleted?.().projects.has(p.projectId)) return false;
		const answers = db
			.select({ answer: memoryAnswer.answer })
			.from(memoryAnswer)
			.where(
				and(
					eq(memoryAnswer.projectId, p.projectId),
					eq(memoryAnswer.deviceId, p.deviceId),
				),
			)
			.all()
			.map((a) => a.answer);
		return (
			answers.includes("facts") &&
			!answers.includes("no") &&
			saidByComputer(db, p.projectId, p.deviceId) !== "nothing"
		);
	}

	/** Whether the waiting text is still kept, and not noted as deleted. */
	const waitingStill = (id: string) =>
		!deps.deleted?.().sessions.has(id) &&
		db
			.select({ id: memoryPending.id })
			.from(memoryPending)
			.where(eq(memoryPending.id, id))
			.get() !== undefined;

	/** What may not wait any longer goes, whether or not anything can be drawn. */
	async function expire() {
		if (!pending) return;
		await pending.sweep();
		const keyless = !model.keyed();
		const gone = pending
			.list()
			.filter((p) => keyless || !wanted(p) || clock() - p.firstAt >= PENDING_MS)
			.map((p) => p.id);
		if (gone.length > 0) await pending.drop(gone, "lost");
	}

	function due(now: number) {
		const all = pending?.list() ?? [];
		const full = all.reduce((sum, p) => sum + p.bytes, 0) > PENDING_ALL_BYTES;
		return all
			.filter(
				(p) =>
					p.attempts < SET_ASIDE &&
					(p.nextAt ?? 0) <= now &&
					(full || p.bytes >= PENDING_ONE_BYTES || p.lastAt <= now - quietMs),
			)
			.sort((a, b) => b.lastAt - a.lastAt);
	}

	const failedPending = (p: PendingSession, code: string) =>
		void db
			.update(memoryPending)
			.set(failure(p.id, p.attempts, code))
			.where(eq(memoryPending.id, p.id))
			.run();

	/** One waiting session. False: no session can be drawn now. */
	async function drawPending(p: PendingSession): Promise<boolean> {
		if (!pending) return true;
		let rows: MemoryViewRow[];
		try {
			rows = await pending.read(p.id);
		} catch {
			log?.("memory: waiting rows cannot be read", { id: p.id });
			await pending.drop([p.id], "lost");
			return true;
		}
		if (rows.length === 0) return true;
		const listed = listedFor(
			p.projectId,
			p.deviceId,
			await nearest(p.projectId, rows),
		);
		const { known } = listed;
		const asked = await ask(
			callsOf(rows, known, p.interactive),
			() => wanted(p) && waitingStill(p.id),
			listed,
		);
		if ("stop" in asked) return false;
		if ("dear" in asked || "skip" in asked) return true;
		if ("failed" in asked) {
			failedPending(p, asked.failed);
			return true;
		}
		if (!wanted(p)) {
			await pending.drop([p.id], "lost");
			return true;
		}
		try {
			// the facts and "drawn" together; the file goes after them
			await pending.finish(p.id, rows.length, () => {
				if (!wanted(p)) return;
				addAll(p.projectId, asked.found, known, rows, (number) => ({
					type: "session",
					session: p.id,
					number,
					device: p.deviceId,
					stored: false,
				}));
			});
		} catch (error) {
			failedPending(p, (error as Error).name);
			return true;
		}
		succeeded();
		return true;
	}

	// ------------------------------------------------------------------------------------------------ Assistant chats

	/** The chats with something new, while they are read at all; newest first. */
	function chats(id?: string) {
		const { on, since, chats: also } = readDrawSettings(db);
		if (!on || !also || since === null) return [];
		return db
			.select(chatColumns)
			.from(assistantChat)
			.leftJoin(memoryChatDraw, eq(memoryChatDraw.chatId, assistantChat.id))
			.where(
				and(
					sql`${assistantChat.updatedAt} > max(${since}, coalesce(${memoryChatDraw.uptoAt}, 0))`,
					id === undefined ? undefined : eq(assistantChat.id, id),
				),
			)
			.orderBy(desc(assistantChat.updatedAt), desc(assistantChat.id))
			.all()
			.map((c) => ({ ...c, since: Math.max(since, c.upto) }));
	}
	type Chat = ReturnType<typeof chats>[number];

	function markChat(
		chat: string,
		values: Partial<typeof memoryChatDraw.$inferInsert>,
	) {
		db.insert(memoryChatDraw)
			.values({ chatId: chat, ...values })
			.onConflictDoUpdate({ target: memoryChatDraw.chatId, set: values })
			.run();
	}

	const failedChat = (c: Chat, code: string) =>
		markChat(c.id, failure(c.id, c.attempts, code));

	/** One chat. False: nothing can be drawn now. */
	async function drawChat(c: Chat): Promise<boolean> {
		const rows = chatRows(db, c.id, c.since, true);
		const last = rows.at(-1);
		// quiet from its last message: a chat that was only renamed is not new
		if (last && last.at > clock() - quietMs) return true;
		const listed = listedFor(null);
		const { known } = listed;
		// gone, or chats are no longer read
		const asked = await ask(
			callsOf(rows, known, true),
			() => chats(c.id).length > 0,
			listed,
		);
		if ("stop" in asked) return false;
		if ("dear" in asked || "skip" in asked) return true;
		if ("failed" in asked) {
			failedChat(c, asked.failed);
			return true;
		}
		try {
			db.transaction(() => {
				// deleted or switched off meanwhile
				if (chats(c.id).length === 0) return;
				for (const fact of asked.found) {
					const row = rows.find((r) => r.number === fact.row);
					if (!row) continue;
					onTopics(
						facts.add({
							project: null,
							kind: fact.kind,
							text: fact.text,
							quote: fact.quote,
							title: fact.title,
							level: fact.level,
							origin: "chat",
							source: { type: "chat", chat: c.id, message: row.uuid },
							happenedAt: row.at,
							replaces:
								fact.replaces === null ? null : known[fact.replaces - 1]?.id,
							lasting: fact.lasting,
						}),
						fact,
					);
				}
				markChat(c.id, { uptoAt: c.updatedAt, attempts: 0, nextAt: null });
			});
		} catch (error) {
			failedChat(c, (error as Error).name);
			return true;
		}
		if (rows.length > 0) succeeded();
		return true;
	}

	const dueChat = (c: Chat, now: number) =>
		c.attempts < SET_ASIDE &&
		(c.nextAt ?? 0) <= now &&
		c.updatedAt <= now - quietMs;

	// ------------------------------------------------------------------------------------------------ imported notes

	/** A project not blocked and not going, whose folder every connection of the computer answered Yes. */
	function mayRead({
		projectId,
		deviceId,
	}: Pick<ImportedGroup, "projectId" | "deviceId">) {
		const row = db
			.select({ blocked: memoryProject.blocked })
			.from(memoryProject)
			.where(eq(memoryProject.id, projectId))
			.get();
		return (
			row?.blocked === false &&
			!deps.deleted?.().projects.has(projectId) &&
			answersYes(projectId, deviceId)
		);
	}
	const importedGroups = (upto: number) =>
		imported?.groups(upto).filter(mayRead) ?? [];

	const budgetFor = (known: Known) =>
		DRAW_CHARS - JSON.stringify(known).length - AROUND;
	const importedCall = (rows: DrawRow[], known: Known): DrawCall => ({
		rows,
		known: known.map(({ n, kind, text }) => ({ n, kind, text })),
		imported: true,
	});

	/** One call of imported notes, when the owner asked for them. False: no more of them now. */
	async function drawImported(): Promise<boolean> {
		if (!imported || !readDrawSettings(db).on) return false;
		const { upto, attempts, nextAt } = imported.run();
		if (upto === null || (nextAt ?? 0) > clock()) return false;
		const [group] = importedGroups(upto);
		if (!group) {
			imported.end();
			return false;
		}
		const listed = listedFor(group.projectId, group.deviceId);
		const { known } = listed;
		const batch = imported.batches(group, upto, budgetFor(known)).next().value;
		if (!batch) return false;
		// stopped, switched off or answered otherwise: nothing is sent
		const still = () =>
			readDrawSettings(db).on && imported.run().upto === upto && mayRead(group);
		const made =
			batch.rows.length > 0
				? await ask([importedCall(batch.rows, known)], still, listed, {
						// a note the owner deletes meanwhile leaves the call
						rowStays: (row) => imported.has(batch.of.get(row)?.id ?? ""),
					})
				: { found: [] };
		if ("stop" in made || "dear" in made || "skip" in made) return false;
		const failed = (code: string) => {
			const next = failure(`imported ${group.projectId}`, attempts, code);
			if (next.nextAt === null) imported.end(true);
			else imported.retryAt(next.attempts, next.nextAt);
			return false;
		};
		if ("failed" in made) return failed(made.failed);
		try {
			db.transaction(() => {
				// what the computer answered may have changed while the model read
				if (!mayRead(group)) return;
				for (const fact of made.found) {
					const from = batch.of.get(fact.row);
					if (!from || !imported.has(from.id)) continue;
					const added = facts.add({
						project: group.projectId,
						kind: fact.kind,
						text: fact.text,
						quote: fact.quote,
						title: fact.title,
						level: fact.level,
						origin: "import",
						source: { type: "none", device: group.deviceId },
						happenedAt: from.at,
						sameAs: fact.same ? known[fact.same - 1]?.id : null,
						lasting: fact.lasting,
					});
					onTopics(added, fact);
					// old notes take no fact's place; one that was there already does not go with the note
					if (added.outcome !== "known" && added.fact)
						imported.link(added.fact.id, from.id);
				}
				imported.read(batch.ids);
			});
		} catch (error) {
			// without this the same call would be paid for again every round
			return failed((error as Error).name);
		}
		if (batch.rows.length > 0) succeeded();
		return true;
	}

	// ------------------------------------------------------------------------------------------------ rounds

	const ready = () =>
		clock() >= pausedUntil &&
		refusedUntil() === null &&
		deps.open?.() !== false &&
		model.ready() === "ready";

	async function run() {
		overLimit = false;
		await expire();
		// also what a deletion or a restore left behind
		imported?.sweep();
		// each session once a round, so that one that stays due cannot hold the round
		const seen = new Set<string>();
		while (!stop.signal.aborted && ready()) {
			// text that is to be deleted goes first
			const text = due(clock()).find((p) => !seen.has(p.id));
			if (text) {
				seen.add(text.id);
				if (!(await drawPending(text))) return;
				// a long round must not keep the others past their day
				await expire();
				continue;
			}
			const now = clock();
			const next = waiting().find(
				(s) =>
					!seen.has(s.id) &&
					s.attempts < SET_ASIDE &&
					(s.nextAt ?? 0) <= now &&
					s.lastAt <= now - quietMs,
			);
			if (next) {
				seen.add(next.id);
				if (!(await draw(next))) return;
				await expire();
				continue;
			}
			const chat = chats().find((c) => !seen.has(c.id) && dueChat(c, now));
			if (chat) {
				seen.add(chat.id);
				if (!(await drawChat(chat))) return;
				continue;
			}
			// old history last: what is new goes first. Each call marks its notes read, so this ends
			if (!(await drawImported())) return;
			await expire();
		}
	}

	const tick = () => {
		round ??= alone(run).finally(() => {
			round = undefined;
		});
		return round;
	};

	/** A project's sessions from before the switch that were not asked for yet. */
	function olderOf(project: string) {
		const { since, older } = readDrawSettings(db);
		if (older.includes(project)) return [];
		return open().filter(
			(s) => s.projectId === project && (since === null || s.lastAt < since),
		);
	}

	const usd = (micros: number) => Math.ceil(micros / 10_000) / 100;

	const unfinished = () => [
		...waiting(),
		...(pending?.list() ?? []),
		...chats(),
	];

	return {
		delivered(session, interactive) {
			const nextAt = clock() + quietMs;
			db.insert(memoryDraw)
				.values({ sessionId: session, interactive, nextAt })
				.onConflictDoUpdate({
					target: memoryDraw.sessionId,
					set: {
						// once no person typed, it stays so
						interactive: sql`min(${memoryDraw.interactive}, excluded.interactive)`,
						nextAt: sql`max(coalesce(${memoryDraw.nextAt}, 0), excluded.next_at)`,
					},
				})
				.run();
		},
		start() {
			if (timer) return;
			stop = new AbortController();
			timer = setInterval(() => {
				void tick().catch((error) =>
					log?.("memory: a round of drawing failed", {
						code: (error as Error).name,
					}),
				);
			}, ROUND_MS);
			timer.unref();
		},
		stop() {
			clearInterval(timer);
			timer = undefined;
			stop.abort();
		},
		tick,
		async estimate(project) {
			const known = knownOf(project);
			const { model: name } = readDrawSettings(db);
			// an estimate only: nothing of it is sent
			let [sessions, guessed, worst] = [0, 0, 0];
			for (const s of olderOf(project)) {
				let calls: DrawCall[];
				try {
					const made = callsOf(await rowsOf(s), known, !!s.interactive);
					calls = withNotes(made, noted(s), s.id);
				} catch {
					continue;
				}
				sessions++;
				for (const call of calls) {
					guessed += costMicros(name, {
						inputTokens: Math.ceil(charsOf(call) / 3),
						outputTokens: GUESSED_OUTPUT,
						cacheWriteTokens: 0,
						cacheReadTokens: 0,
					});
					worst += worstCaseMicros(name, charsOf(call));
				}
			}
			return { sessions, estimatedUsd: usd(guessed), atMostUsd: usd(worst) };
		},
		older(project) {
			if (!readDrawSettings(db).on)
				throw new NeoError("CONFLICT", "Switch on Draw facts first");
			const count = olderOf(project).length;
			addOlder(db, project, clock());
			return count;
		},
		imported() {
			const at = clock();
			const run = imported?.run();
			const running = (run?.upto ?? null) !== null;
			const { model: name } = readDrawSettings(db);
			let [notes, summaries, guessed] = [0, 0, 0];
			let kept = 0;
			for (const group of imported?.groups(run?.upto ?? at) ?? []) {
				if (!mayRead(group)) {
					kept += group.notes + group.summaries;
					continue;
				}
				notes += group.notes;
				summaries += group.summaries;
				if (running || !imported) continue;
				const known = knownOf(group.projectId, group.deviceId);
				for (const batch of imported.batches(group, at, budgetFor(known)))
					if (batch.rows.length > 0)
						guessed += costMicros(name, {
							inputTokens: Math.ceil(
								charsOf(importedCall(batch.rows, known)) / 3,
							),
							outputTokens: GUESSED_OUTPUT,
							cacheWriteTokens: 0,
							cacheReadTokens: 0,
						});
			}
			return {
				running,
				failed: run?.failed ?? false,
				overLimit: running && overLimit,
				notes,
				summaries,
				kept,
				estimatedUsd: usd(guessed),
				facts: imported?.facts() ?? 0,
				at,
			};
		},
		drawImported(upto) {
			if (!readDrawSettings(db).on)
				throw new NeoError("CONFLICT", "Switch on Draw facts first");
			// a second click while a run is under way changes nothing
			if (!imported || imported.run().upto !== null) return;
			imported.start(Math.min(upto, clock()));
			// asked by the owner: the pause after failures ends too
			fresh();
		},
		stopImported() {
			imported?.end();
		},
		status() {
			const list = unfinished();
			return {
				waiting: list.filter((s) => s.attempts < SET_ASIDE).length,
				setAside: list.filter((s) => s.attempts >= SET_ASIDE).length,
				lost: pending?.lost() ?? 0,
				failing: clock() < pausedUntil,
				failingSince: clock() < pausedUntil ? failingSince : null,
				refusedUntil: refusedUntil(),
				overLimit,
				lastAt,
			};
		},
		failing: () => clock() < pausedUntil || refusedUntil() !== null,
		setAside: () =>
			waiting()
				.filter((s) => s.attempts >= SET_ASIDE)
				.map((s) => ({
					session: s.id,
					project: s.projectId,
					title: s.title,
					lastAt: s.lastAt,
				})),
		retry(session) {
			mark(session, { attempts: 0, nextAt: null });
			// asked by the owner: the pause after failures ends too
			fresh();
		},
		retryAll() {
			for (const s of waiting())
				if (s.attempts >= SET_ASIDE) mark(s.id, { attempts: 0, nextAt: null });
			db.update(memoryPending)
				.set({ attempts: 0, nextAt: null })
				.where(gte(memoryPending.attempts, SET_ASIDE))
				.run();
			db.update(memoryChatDraw)
				.set({ attempts: 0, nextAt: null })
				.where(gte(memoryChatDraw.attempts, SET_ASIDE))
				.run();
			fresh();
		},
		lift() {
			refusal = null;
		},
		olderList() {
			const { on, since, older } = readDrawSettings(db);
			if (!on || since === null) return [];
			const counts = new Map<string, number>();
			for (const s of open())
				if (s.lastAt < since)
					counts.set(s.projectId, (counts.get(s.projectId) ?? 0) + 1);
			return [...counts].map(([project, sessions]) => ({
				project,
				sessions,
				queued: older.includes(project) ? sessions : 0,
			}));
		},
		pendingList: () =>
			(pending?.list() ?? []).map((p) => ({
				id: p.id,
				project: p.projectId,
				device: p.deviceId,
				since: p.firstAt,
				rows: p.rows,
				setAside: p.attempts >= SET_ASIDE,
			})),
		tryNow(id) {
			return alone(async () => {
				const found = pending?.list().find((p) => p.id === id);
				if (!pending || !found)
					throw new NeoError("NOT_FOUND", "No such waiting session");
				const state = model.ready();
				const limit = "The monthly limit is reached";
				if (state === "off")
					throw new NeoError("CONFLICT", "Switch on Draw facts first");
				if (state === "no-key")
					throw new NeoError("CONFLICT", "There is no API key");
				if (state === "limit") throw new NeoError("CONFLICT", limit);
				if (deps.open?.() === false)
					throw new NeoError("UNAVAILABLE", "Nothing can be sent right now");
				if (!wanted(found)) {
					await pending.drop([id], "lost");
					return;
				}
				fresh();
				if (!(await drawPending({ ...found, attempts: 0 })))
					throw new NeoError(
						"CONFLICT",
						refusedUntil() === null ? limit : NEEDS_RETENTION,
					);
			});
		},
	};
}

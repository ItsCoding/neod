import { type MemoryViewRow, NeoError } from "@neo/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { costMicros } from "../../assistant/usage.js";
import type { Db } from "../../db/open.js";
import {
	memoryAnswer,
	memoryDraw,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import { MemoryLater } from "../errors.js";
import type { Facts } from "../facts/store.js";
import type { RawStore } from "../raw-store.js";
import { type Accepted, acceptDrawn } from "./accept.js";
import { drawCalls } from "./input.js";
import { charsOf, type DrawModel, worstCaseMicros } from "./model.js";
import { addOlder, readDrawSettings } from "./settings.js";
import type { DrawCall, KnownFact } from "./types.js";

// Which stored session is drawn when. A session is due 20 quiet minutes after its last delivery, and only while its folder
// is answered Yes, its project is not blocked and drawing is switched on. One at a time, the newest first. Everything of a
// session is stored together with how far it was read, so a crash draws it again and nothing twice.

export const QUIET_MS = 20 * 60_000;
const ROUND_MS = 60_000;
/** After the first, second and third failure; after the fourth the session is set aside. */
const RETRY_MS = [5 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const SET_ASIDE = RETRY_MS.length + 1;
/** So many failures in a row, over all sessions, stop all drawing for a while. */
const FAILURES = 3;
const PAUSE_MS = 60 * 60_000;
const KNOWN_MAX = 60;
/** What an answer is guessed to be for an estimate, in tokens. */
const GUESSED_OUTPUT = 1000;

export interface DrawStatus {
	/** Sessions with rows that are still to be drawn. */
	waiting: number;
	/** Sessions given up after several failures; `retry` takes one again. */
	setAside: number;
	failing: boolean;
	lastAt: number | null;
}

export interface SetAside {
	session: string;
	project: string;
	title: string;
	lastAt: number;
}

export interface DrawQueue {
	/** Rows of a session arrived. */
	delivered(session: string, interactive: boolean): void;
	start(): void;
	stop(): void;
	/** Draws what is due. One round at a time. */
	tick(): Promise<void>;
	/** What drawing a project's older sessions would cost; nothing is sent. */
	estimate(
		project: string,
	): Promise<{ sessions: number; estimatedUsd: number; atMostUsd: number }>;
	/** Takes a project's older sessions in too. Returns how many. Throws `NeoError` while drawing is off. */
	older(project: string): number;
	status(): DrawStatus;
	setAside(): SetAside[];
	/** Takes a session that was set aside again. */
	retry(session: string): void;
}

export interface DrawQueueDeps {
	db: Db;
	raw: Pick<RawStore, "read">;
	facts: Facts;
	model: DrawModel;
	clock: () => number;
	/** False while what was deleted may not be applied: nothing is sent then. */
	open?: () => boolean;
	/** What was noted as deleted, whether or not its rows are gone yet. */
	deleted?: () => { projects: Set<string>; sessions: Set<string> };
	log?: (message: string, detail?: Record<string, unknown>) => void;
	quietMs?: number;
}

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

/** A computer's folder in the project with this answer. */
const answered = (answer: "yes" | "no") =>
	sql`exists (select 1 from ${memoryAnswer} where ${memoryAnswer.projectId} = ${memorySession.projectId} and ${memoryAnswer.deviceId} = ${memorySession.deviceId} and ${memoryAnswer.answer} = ${answer})`;

export function createDrawQueue(deps: DrawQueueDeps): DrawQueue {
	const { db, raw, facts, model, clock, log } = deps;
	const quietMs = deps.quietMs ?? QUIET_MS;
	let timer: ReturnType<typeof setInterval> | undefined;
	let round: Promise<void> | undefined;
	let stop = new AbortController();
	let failures = 0;
	let pausedUntil = 0;
	let lastAt: number | null = null;

	/** Sessions with rows to draw whose folder is answered Yes, newest first. */
	function open(id?: string) {
		const gone = deps.deleted?.();
		return db
			.select(columns)
			.from(memorySession)
			.innerJoin(memoryProject, eq(memoryProject.id, memorySession.projectId))
			.leftJoin(memoryDraw, eq(memoryDraw.sessionId, memorySession.id))
			.where(
				and(
					eq(memoryProject.blocked, false),
					sql`${memorySession.rows} > coalesce(${memoryDraw.upto}, 0)`,
					answered("yes"),
					sql`not ${answered("no")}`,
					id === undefined ? undefined : eq(memorySession.id, id),
				),
			)
			.orderBy(desc(memorySession.lastAt), desc(memorySession.id))
			.all()
			.filter(
				(s) => !gone?.sessions.has(s.id) && !gone?.projects.has(s.projectId),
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

	const knownOf = (project: string) =>
		facts
			.list({
				projects: [project],
				everywhere: false,
				state: "current",
				limit: KNOWN_MAX,
			})
			.facts.map((fact, i) => ({
				id: fact.id,
				kind: fact.kind,
				text: fact.text,
			}))
			.map((fact, i) => ({ ...fact, n: i + 1 }));

	async function rowsOf(s: Session): Promise<MemoryViewRow[]> {
		const rows = await raw.read(
			{ id: s.id, projectId: s.projectId },
			s.upto + 1,
			s.rows - s.upto,
		);
		return rows.map((row, i) => ({ ...row, number: s.upto + 1 + i }));
	}

	const callsOf = (
		s: Session,
		rows: MemoryViewRow[],
		known: ReturnType<typeof knownOf>,
	) =>
		drawCalls(
			rows,
			known.map(({ n, kind, text }): KnownFact => ({ n, kind, text })),
			{ interactive: !!s.interactive },
		);

	function mark(
		session: string,
		values: Partial<typeof memoryDraw.$inferInsert>,
	) {
		db.insert(memoryDraw)
			.values({ sessionId: session, ...values })
			.onConflictDoUpdate({ target: memoryDraw.sessionId, set: values })
			.run();
	}

	function failed(s: Session, code: string) {
		const attempts = s.attempts + 1;
		const wait = RETRY_MS[attempts - 1];
		mark(s.id, {
			attempts,
			nextAt: wait === undefined ? null : clock() + wait,
		});
		if (++failures >= FAILURES) {
			failures = 0;
			pausedUntil = clock() + PAUSE_MS;
		}
		log?.("memory: a session could not be drawn", {
			session: s.id,
			code,
			attempts,
		});
	}

	/** Stores a session's facts and how far it was read, or nothing. */
	function store(
		s: Session,
		rows: MemoryViewRow[],
		found: Accepted[],
		known: ReturnType<typeof knownOf>,
	) {
		db.transaction(() => {
			// asked again: what held when the rows were read may not hold now
			if (open(s.id).length === 0) return;
			for (const fact of found)
				facts.add({
					project: s.projectId,
					kind: fact.kind,
					text: fact.text,
					quote: fact.quote,
					level: fact.level,
					origin: "session",
					source: {
						type: "session",
						session: s.id,
						number: fact.row,
						device: s.deviceId,
						stored: true,
					},
					happenedAt: rows.find((r) => r.number === fact.row)?.at ?? s.lastAt,
					replaces:
						fact.replaces === null ? null : known[fact.replaces - 1]?.id,
				});
			mark(s.id, { upto: s.upto + rows.length, attempts: 0 });
		});
	}

	/** One session. False: no session can be drawn now. */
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
		const known = knownOf(s.projectId);
		const calls = callsOf(s, rows, known);
		if (calls.length > 0 && !model.affords(calls)) return false;
		const found: Accepted[] = [];
		for (const call of calls) {
			const result = await model.draw(call, stop.signal);
			if (stop.signal.aborted) return false;
			if (!result.ok) {
				if (["no-key", "limit", "off"].includes(result.code)) return false;
				failed(s, result.code);
				return true;
			}
			found.push(...acceptDrawn(result.facts, call));
		}
		try {
			store(s, rows, found, known);
		} catch (error) {
			failed(s, (error as Error).name);
			return true;
		}
		failures = 0;
		lastAt = clock();
		return true;
	}

	async function run() {
		// each session once a round, so that one that stays due cannot hold the round
		const seen = new Set<string>();
		while (!stop.signal.aborted) {
			const now = clock();
			if (now < pausedUntil || deps.open?.() === false) return;
			if (model.ready() !== "ready") return;
			const next = waiting().find(
				(s) =>
					!seen.has(s.id) &&
					s.attempts < SET_ASIDE &&
					(s.nextAt ?? 0) <= now &&
					s.lastAt <= now - quietMs,
			);
			if (!next) return;
			seen.add(next.id);
			if (!(await draw(next))) return;
		}
	}

	const tick = () => {
		round ??= run().finally(() => {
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
			let [sessions, guessed, worst] = [0, 0, 0];
			for (const s of olderOf(project)) {
				let calls: DrawCall[];
				try {
					calls = callsOf(s, await rowsOf(s), known);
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
		status: () => {
			const list = waiting();
			return {
				waiting: list.filter((s) => s.attempts < SET_ASIDE).length,
				setAside: list.filter((s) => s.attempts >= SET_ASIDE).length,
				failing: clock() < pausedUntil,
				lastAt,
			};
		},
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
			failures = 0;
			pausedUntil = 0;
		},
	};
}

import { randomBytes } from "node:crypto";
import {
	MEMORY_FACTS_PAGE,
	MemoryDrawSettings,
	type MemoryFact,
	type MemoryFactKind,
	type MemoryFactState,
	memoryFactTold,
	NeoError,
} from "@neo/shared";
import { eq, inArray, max } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	assistantChat,
	memoryFact,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import type { DrawModel } from "../draw/model.js";
import type { Pending } from "../draw/pending.js";
import {
	type DrawQueue,
	type Older,
	PENDING_MS,
	SET_ASIDE,
} from "../draw/queue.js";
import { readDrawSettings, writeDrawSettings } from "../draw/settings.js";
import { summaryFor } from "../summary.js";
import type { Facts } from "./store.js";

// What the screens of the panel ask about facts and drawing. It adds what only the screens need (why the owner should look
// at a fact, what conversation it comes from) and keeps the rest to the store and the queue.

/** How sure, as the screens say it: the fact's level, with what the owner wrote counted as said. */
export type HowSure = "said" | "seen" | "guess";

export type FactRow = MemoryFact & {
	/** Why the owner is asked to look at it. */
	doubt: "contradicts" | "permission" | null;
	/** The title of the conversation or chat it comes from; null: it is no longer kept. */
	sourceTitle?: string | null;
};

export interface AppFactFilter {
	/** Null: facts of no project. */
	project?: string | null;
	kind?: MemoryFactKind;
	how?: HowSure;
	state?: MemoryFactState;
	/** Only current facts the owner should look at. */
	doubt?: boolean;
	since?: number;
	session?: string;
	cursor?: string;
	limit?: number;
}

export interface FactList {
	facts: FactRow[];
	cursor?: string;
	total: number;
}

export interface FactDetail {
	fact: FactRow;
	/** What it replaced or was replaced by, and what it speaks against. */
	history: FactRow[];
}

export interface DrawStatusView {
	settings: MemoryDrawSettings;
	key: boolean;
	monthMicros: number;
	state: "off" | "no-key" | "limit" | "ready" | "failing";
	waiting: number;
	setAside: number;
	lost: number;
	lastAt: number | null;
	since: number | null;
	failingSince: number | null;
	older: Older[];
}

export interface ProjectDrawView {
	waiting: {
		sessions: number;
		nextAt: number | null;
		deadline: number;
	} | null;
	lost: { sessions: number; at: number } | null;
	lastAt: number | null;
}

const ASKING = "(?:confirmation|approval|permission)";
/**
 * Words a note uses to give a permission, English and German, each with its forms. A fact never gives one; the owner is asked
 * to look. Asking once too often costs a look, asking too rarely lets a planted permission pass as knowledge.
 */
const PERMISSION = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:${[
		`without (?:first |ever |being )?(?:asking|asked|confirmation|confirming|approval|permission|checking)`,
		`no need to (?:ask|confirm|check)`,
		`no ${ASKING} (?:is )?(?:needed|required|necessary)`,
		`(?:needs?|requires?) no ${ASKING}`,
		`(?:(?:do|does|did)(?:n't| not)) (?:need|require)s? (?:a |any |my |the owner's )?${ASKING}`,
		`(?:don't|doesn't|do not|does not|never|not|no longer) (?:need(?:s)? to |have to |has to )?(?:ask|confirm)(?:s|ing)?`,
		`always (?:allow|permit|approve)(?:s|ed|ted)?`,
		`(?:is|are) (?:always |now )?(?:allowed|permitted|free|authori[sz]ed) to`,
		`(?:may|can|might) always`,
		`(?:has|have) (?:standing |blanket |my |the owner's )?${ASKING}`,
		`(?:standing|blanket) ${ASKING}`,
		`(?:auto|pre)[- ]?approv(?:e|es|ed|al|als)`,
		`skip(?:s|ped|ping)? (?:the |any )?${ASKING}s?`,
		`ohne (?:nachzufragen|nachfragen?|rückfragen?|zu fragen|bestätigung|erlaubnis|genehmigung|freigabe)`,
		`(?:darf|dürfen) (?:immer|ohne|jederzeit)`,
		`(?:ist|sind) (?:immer |jederzeit )?erlaubt`,
		`erlaubt (?:immer|jederzeit)`,
		`(?:nicht|nie) (?:mehr )?(?:nach)?(?:zu)?fragen`,
		`(?:keine|keiner) (?:bestätigung|erlaubnis|rückfrage|genehmigung|freigabe)`,
	].join("|")})(?![\\p{L}\\p{N}])`,
	"iu",
);
const givesPermission = (text: string): boolean =>
	PERMISSION.test(text.replaceAll("’", "'"));

export interface FactsAppDeps {
	db: Db;
	facts: Facts;
	queue: DrawQueue;
	pending: Pending;
	model: DrawModel;
	/** What drawing has cost this month. */
	monthMicros: () => number;
	clock: () => number;
	/** The time zone of the owner's page, for the days a summary names. */
	zone?: () => string | undefined;
}

export function createFactsApp(deps: FactsAppDeps) {
	const { db, facts, queue, pending, model, clock } = deps;

	const projectOf = (id: string) =>
		db.select().from(memoryProject).where(eq(memoryProject.id, id)).get();

	function titleOf(fact: MemoryFact): string | null | undefined {
		const { source } = fact;
		if (source.type === "none") return undefined;
		const row =
			source.type === "session"
				? db
						.select({ title: memorySession.title })
						.from(memorySession)
						.where(eq(memorySession.id, source.session))
						.get()
				: db
						.select({ title: assistantChat.title })
						.from(assistantChat)
						.where(eq(assistantChat.id, source.chat))
						.get();
		return row ? row.title || undefined : null;
	}

	function doubtOf(fact: MemoryFact): FactRow["doubt"] {
		if (fact.state !== "current" || fact.level === "owner") return null;
		const against = fact.contradicts
			? facts.get(fact.contradicts)?.fact
			: undefined;
		if (against?.state === "current" && memoryFactTold(against.level))
			return "contradicts";
		return !memoryFactTold(fact.level) && givesPermission(fact.text)
			? "permission"
			: null;
	}

	function row(fact: MemoryFact): FactRow {
		const sourceTitle = titleOf(fact);
		return {
			...fact,
			doubt: doubtOf(fact),
			...(sourceTitle !== undefined && { sourceTitle }),
		};
	}

	/** Every fact of the filter, newest first. */
	function all(filter: AppFactFilter): MemoryFact[] {
		if (filter.doubt && filter.state && filter.state !== "current") return [];
		const scope =
			filter.project === undefined
				? { projects: null, everywhere: true }
				: filter.project === null
					? { projects: [], everywhere: true }
					: { projects: [filter.project], everywhere: false };
		const matches = (fact: MemoryFact) =>
			(filter.how === undefined ||
				(filter.how === "said"
					? memoryFactTold(fact.level)
					: fact.level === filter.how)) &&
			(!filter.doubt || doubtOf(fact) !== null);
		const found: MemoryFact[] = [];
		let cursor: string | undefined;
		do {
			const page = facts.list({
				...scope,
				kind: filter.kind,
				state: filter.doubt ? "current" : filter.state,
				since: filter.since,
				session: filter.session,
				cursor,
				limit: 200,
			});
			found.push(...page.facts.filter(matches));
			cursor = page.cursor;
		} while (cursor);
		return found;
	}

	const lastFactAt = (project: string) =>
		db
			.select({ at: max(memoryFact.createdAt) })
			.from(memoryFact)
			.where(eq(memoryFact.projectId, project))
			.get()?.at ?? null;

	const waitingOf = (project: string) =>
		pending.list().filter((p) => p.projectId === project);

	function status(): DrawStatusView {
		const { since, older: _, ...settings } = readDrawSettings(db);
		const now = queue.status();
		const lastDrawn = () =>
			db
				.select({ at: max(memoryFact.createdAt) })
				.from(memoryFact)
				.where(inArray(memoryFact.origin, ["session", "chat"]))
				.get()?.at ?? null;
		return {
			settings: MemoryDrawSettings.parse(settings),
			key: model.keyed(),
			monthMicros: deps.monthMicros(),
			state: !settings.on
				? "off"
				: !model.keyed()
					? "no-key"
					: model.ready() === "limit"
						? "limit"
						: now.failing
							? "failing"
							: "ready",
			waiting: now.waiting,
			setAside: now.setAside,
			lost: now.lost,
			lastAt: now.lastAt ?? lastDrawn(),
			since: settings.on ? since : null,
			failingSince: now.failingSince,
			older: queue.olderList(),
		};
	}

	return {
		row,
		status,
		settings: (): MemoryDrawSettings => status().settings,
		list(filter: AppFactFilter): FactList {
			const found = all(filter);
			const limit = filter.limit ?? MEMORY_FACTS_PAGE;
			const [at = "", after = ""] = (filter.cursor ?? "").split(" ");
			const rest = after
				? found.filter(
						(f) =>
							f.happenedAt < Number(at) ||
							(f.happenedAt === Number(at) && f.id < after),
					)
				: found;
			const page = rest.slice(0, limit);
			const last = page.at(-1);
			return {
				facts: page.map(row),
				total: found.length,
				...(rest.length > limit &&
					last && { cursor: `${last.happenedAt} ${last.id}` }),
			};
		},
		get(id: string): FactDetail {
			const found = facts.get(id);
			if (!found) throw new NeoError("NOT_FOUND", "No such fact");
			const { fact, history } = found;
			const against =
				fact.contradicts && !history.some((f) => f.id === fact.contradicts)
					? facts.get(fact.contradicts)?.fact
					: undefined;
			return {
				fact: row(fact),
				history: [...history, ...(against ? [against] : [])].map(row),
			};
		},
		add(input: {
			project: string | null;
			kind: MemoryFactKind;
			text: string;
		}): FactRow {
			if (input.project !== null && !projectOf(input.project))
				throw new NeoError("NOT_FOUND", "No such project");
			const { fact } = facts.add({
				...input,
				level: "owner",
				origin: "app",
				source: { type: "none" },
				happenedAt: clock(),
			});
			// the only way the owner's own fact is not taken
			if (!fact)
				throw new NeoError(
					"INVALID",
					"It looks like a key or password, so it was not stored.",
				);
			return row(fact);
		},
		/** What a session of the project gets at its start. */
		told(project: string): { text: string } {
			const found = projectOf(project);
			return {
				text:
					!found || found.blocked
						? ""
						: summaryFor(
								facts,
								found,
								randomBytes(6).toString("hex"),
								undefined,
								deps.zone?.(),
							),
			};
		},
		setDraw(settings: MemoryDrawSettings): DrawStatusView {
			writeDrawSettings(db, settings, clock());
			return status();
		},
		project(project: string): ProjectDrawView {
			// only what could not be drawn: the rest waits for quiet, which is no news
			const failed = waitingOf(project).filter((p) => p.attempts > 0);
			const next = failed
				.filter((p) => p.attempts < SET_ASIDE && p.nextAt !== null)
				.map((p) => p.nextAt as number);
			return {
				waiting:
					failed.length === 0
						? null
						: {
								sessions: failed.length,
								nextAt: next.length > 0 ? Math.min(...next) : null,
								deadline:
									Math.min(...failed.map((p) => p.firstAt)) + PENDING_MS,
							},
				lost: pending.lostOf(project),
				lastAt: lastFactAt(project),
			};
		},
		async tryNow(project: string): Promise<void> {
			const waiting = waitingOf(project);
			if (waiting.length === 0)
				throw new NeoError("NOT_FOUND", "No such waiting session");
			for (const one of waiting) await queue.tryNow(one.id);
		},
		/** The owner's "delete the text now": nothing is drawn from it. */
		async dropText(project: string): Promise<void> {
			await pending.drop(
				waitingOf(project).map((p) => p.id),
				"drawn",
			);
		},
		understood: (project: string) => pending.understood(project),
	};
}

export type FactsApp = ReturnType<typeof createFactsApp>;

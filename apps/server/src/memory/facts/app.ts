import { randomBytes } from "node:crypto";
import {
	MEMORY_FACTS_PAGE,
	MemoryDrawSettings,
	type MemoryFact,
	type MemoryFactKind,
	type MemoryFactState,
	type MemoryImportedDraw,
	memoryFactTold,
	NeoError,
} from "@neo/shared";
import { eq, inArray, max } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	assistantChat,
	memoryAnswer,
	memoryDevice,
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
import { answerInForce } from "../installation.js";
import { readNotesSettings } from "../running/settings.js";
import type { RunningNotes } from "../running/store.js";
import { givenBy, type SearchScope, showsFrom } from "../search.js";
import { startForm, toldAfter, toldFacts } from "../summary.js";
import { heldBack } from "./permission.js";
import { type Facts, factDevice } from "./store.js";

// What the screens of the panel ask about facts and drawing. It adds what only the screens need (why the owner should look
// at a fact, what conversation it comes from) and keeps the rest to the store and the queue.

/** How sure, as the screens say it: the fact's level, with what the owner wrote counted as said. */
export type HowSure = "said" | "seen" | "guess";

export type FactRow = MemoryFact & {
	/** Why the owner is asked to look at it. */
	doubt: "contradicts" | "permission" | null;
	/** With `contradicts`: what the other one of the pair says, and when. */
	against?: { text: string; happenedAt: number };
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
	state: "off" | "no-key" | "limit" | "retention" | "ready" | "failing";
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
	/** The running notes, which a session is told of too. */
	notes?: Pick<RunningNotes, "recent" | "ofSession" | "forForm" | "numberOf">;
}

/** What a project's session is told at its start, and what a computer gives again after a compaction. */
export interface Told {
	text: string;
	/** Of the newest session a computer wrote notes of; null where there is none. */
	after: { device: string; computer: string; text: string } | null;
}

export function createFactsApp(deps: FactsAppDeps) {
	const { db, facts, queue, pending, model, clock } = deps;

	const projectOf = (id: string) =>
		db.select().from(memoryProject).where(eq(memoryProject.id, id)).get();

	/** Whether a computer's Yes is in force: running notes are told under that answer only. */
	const saysYes = (project: string) =>
		db
			.select({ device: memoryAnswer.deviceId, answer: memoryAnswer.answer })
			.from(memoryAnswer)
			.where(eq(memoryAnswer.projectId, project))
			.all()
			.some(
				(entry) =>
					answerInForce(db, project, entry.device, entry.answer) === "yes",
			);

	const computerName = (id: string) =>
		db
			.select({ name: memoryDevice.name })
			.from(memoryDevice)
			.where(eq(memoryDevice.id, id))
			.get()?.name ?? "a computer that is gone";

	function after(
		project: { id: string; name: string },
		scope: SearchScope,
		tag: string,
		zone: string | undefined,
	): Told["after"] {
		if (!deps.notes || readNotesSettings(db).who !== "computer") return null;
		const { except } = readNotesSettings(db);
		const held = (from: string) =>
			!except.includes(from) &&
			showsFrom(scope, project.id, from) &&
			givenBy(db, project.id, from) === "all";
		const recent = deps.notes.recent(project.id, held);
		const newest = [...recent.summaries, ...recent.notes]
			.filter((note) => note.by === "computer" && note.session)
			.sort((a, b) => b.at - a.at)[0];
		if (!newest?.session) return null;
		// the computer holds only what it wrote itself
		const of = deps.notes.ofSession(newest.session);
		const session = {
			summary: of.summary?.by === "computer" ? of.summary : null,
			notes: of.notes.filter(
				(note) => note.by === "computer" && !note.replacedBy,
			),
		};
		// that computer's own facts, which it gives again also while neod cannot be asked
		const { lines } = toldFacts(
			facts,
			project,
			tag,
			(fact) =>
				factDevice(fact) === newest.device &&
				showsFrom(scope, project.id, factDevice(fact), "fact"),
			zone,
		);
		const text = toldAfter(
			deps.notes,
			project,
			tag,
			held,
			lines,
			session,
			zone,
		);
		return text
			? {
					device: newest.device,
					computer: computerName(newest.device),
					text,
				}
			: null;
	}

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
		return heldBack(fact) ? "permission" : null;
	}

	function row(fact: MemoryFact): FactRow {
		const sourceTitle = titleOf(fact);
		const doubt = doubtOf(fact);
		const other =
			doubt === "contradicts" && fact.contradicts
				? facts.get(fact.contradicts)?.fact
				: undefined;
		return {
			...fact,
			doubt,
			...(other && {
				against: { text: other.text, happenedAt: other.happenedAt },
			}),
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
				.where(inArray(memoryFact.origin, ["session", "chat", "import"]))
				.get()?.at ?? null;
		return {
			settings: MemoryDrawSettings.parse(settings),
			key: model.keyed(),
			monthMicros: deps.monthMicros(),
			state: !settings.on
				? "off"
				: !model.keyed()
					? "no-key"
					: model.ready() === "limit" || now.overLimit
						? "limit"
						: now.refusedUntil !== null
							? "retention"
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
		/** Facts from the imported notes: what a run would read and cost. Nothing is sent. */
		imported(): MemoryImportedDraw {
			const { on, limitUsd } = readDrawSettings(db);
			const left = limitUsd * 1_000_000 - deps.monthMicros();
			return {
				...queue.imported(),
				on,
				key: model.keyed(),
				leftUsd: Math.max(0, Math.floor(left / 10_000) / 100),
			};
		},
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
		/**
		 * What a session of the project gets at its start, on a computer that may see all of it: the facts, and the running
		 * notes while they are on. Nothing of what a computer that says No now sent. `after`: what a computer gives again
		 * after a compaction, of the newest session it wrote notes of.
		 */
		told(project: string): Told {
			const found = projectOf(project);
			if (!found || found.blocked) return { text: "", after: null };
			const scope: SearchScope = {
				projects: null,
				given: (of, device) => givenBy(db, of, device),
			};
			const tag = randomBytes(6).toString("hex");
			const zone = deps.zone?.();
			const known = toldFacts(
				facts,
				found,
				tag,
				(fact) => showsFrom(scope, found.id, factDevice(fact), "fact"),
				zone,
			);
			// with running notes, one block holds the facts too: for a full Yes, as a session gets it
			const form =
				deps.notes && readNotesSettings(db).who !== "off" && saysYes(found.id)
					? startForm(
							deps.notes,
							found,
							tag,
							(from) => showsFrom(scope, found.id, from),
							computerName,
							known.lines,
							[],
							zone,
						)
					: undefined;
			return {
				text: form ? form.text : known.text,
				after: form ? after(found, scope, tag, zone) : null,
			};
		},
		setDraw(settings: MemoryDrawSettings): DrawStatusView {
			writeDrawSettings(db, settings, clock());
			return status();
		},
		project(project: string): ProjectDrawView {
			const { refusedUntil } = queue.status();
			// only what could not be drawn: the rest waits for quiet, which is no news. With the model refused, all of it waits
			// for the same thing
			const failed = waitingOf(project).filter(
				(p) => refusedUntil !== null || p.attempts > 0,
			);
			const next =
				refusedUntil !== null
					? [refusedUntil]
					: failed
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
			if (waiting.length === 0) {
				// refused with nothing waiting: the next conversation is taken and tried
				if (queue.status().refusedUntil === null)
					throw new NeoError("NOT_FOUND", "No such waiting session");
				queue.lift();
				return;
			}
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

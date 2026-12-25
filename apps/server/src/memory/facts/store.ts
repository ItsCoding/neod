import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
	randomUUID,
} from "node:crypto";
import {
	MEMORY_FACT_QUOTE_MAX,
	MEMORY_FACT_TEXT_MAX,
	MEMORY_FACTS_PAGE,
	type MemoryDelete,
	type MemoryFact,
	type MemoryFactKind,
	type MemoryFactLevel,
	type MemoryFactOrigin,
	type MemoryFactSource,
	type MemoryFactState,
	memoryFactTold,
	memoryLine,
	NeoError,
	removeSecrets,
} from "@neo/shared";
import {
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	not,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryFact, memorySession } from "../../db/schema.js";
import type { Decision } from "../decisions.js";
import { monthsBefore } from "../keep.js";
import type { FactKeys } from "../keys.js";
import { heldBack } from "./permission.js";

// Facts and their history. The text and the quote are sealed with the project's fact key before they reach the database, and
// nothing here puts either into a log, an error or a listener. How far a fact is trusted is given by the caller's code; here
// only its consequences hold: what may replace what, and what comes back when something turns out wrong.

export interface FactInput {
	project: string | null;
	kind: MemoryFactKind;
	text: string;
	quote?: string | null;
	/** A model's wording of a `said` fact, whose `text` is the typed sentence. */
	title?: string | null;
	level: MemoryFactLevel;
	origin: MemoryFactOrigin;
	source: MemoryFactSource;
	happenedAt: number;
	/** The current fact this one takes the place of, if it may. */
	replaces?: string | null;
	/** The row in `assistant_memory` a moved note keeps. */
	/** The note it was taken from: a fact of its own, never merged with one that says the same. */
	noteId?: string;
	/** Never merged into another fact; only the one it replaces, when the text is the same, stays as it is. */
	apart?: boolean;
	/** For a `said` fact of a model: when the sentence it rests on was typed. */
	typedAt?: number;
}

export type FactOutcome =
	| "added"
	| "known"
	| "refused-wrong"
	/** The owner deleted it; only they write it again. */
	| "refused-deleted"
	| "contradiction"
	| "secret";

export interface FactFilter {
	/** Null: every project. */
	projects: string[] | null;
	/** Also the facts without a project. */
	everywhere: boolean;
	kind?: MemoryFactKind;
	level?: MemoryFactLevel;
	state?: MemoryFactState;
	device?: string;
	/** Only what neod has learned from this time on. */
	since?: number;
	/** Only what is about a time in [from, to). */
	happened?: { from: number; to: number };
	session?: string;
	chat?: string;
	cursor?: string;
	limit?: number;
}

/** What a deletion takes of the facts. */
/** `facts`: these ones, whose imported note went (`import/drawn.ts`). */
export type FactRemoval =
	MemoryDelete | { forget: string } | { chat: string } | { facts: string[] };

/** The Assistant's old list, kept in step with the facts without a project. */
export interface NoteMirror {
	put(noteId: string, fact: MemoryFact): void;
	drop(noteId: string): void;
}

export interface Facts {
	add(input: FactInput): { outcome: FactOutcome; fact: MemoryFact | null };
	get(id: string): { fact: MemoryFact; history: MemoryFact[] } | null;
	/** Newest first. */
	list(filter: FactFilter): { facts: MemoryFact[]; cursor?: string };
	/**
	 * The facts of a project that changed after a place, the oldest change first: what pages are written from. `at`: when the
	 * fact was last changed. Every row comes, so that a reader gets past one that cannot be opened (`fact` null).
	 */
	changed(
		project: string,
		after: { at: number; id: string } | null,
		limit: number,
	): { id: string; at: number; fact: MemoryFact | null }[];
	/** The owner's text: a new `owner` fact, the old one `replaced`. */
	correct(id: string, text: string, kind?: MemoryFactKind): MemoryFact;
	/** What a wrong fact had replaced is current again. */
	markWrong(ids: string[]): void;
	restore(id: string): MemoryFact;
	/** The owner's merge: `old` is replaced by `by`. */
	replace(old: string, by: string): void;
	/** `replaced` without a successor. */
	end(id: string): void;
	/** "It is true": it becomes the owner's, and what it spoke against gives way. */
	confirm(id: string): MemoryFact;
	pin(id: string, on: boolean): void;
	/** Deletes for good; noted first. */
	delete(ids: string[]): void;
	/** The facts a deletion takes with it. */
	matching(what: FactRemoval): string[];
	count(what: FactRemoval): number;
	/** The projects these facts are of. */
	projectsOf(ids: string[]): string[];
	/** Deletes what the caller has noted already. */
	drop(ids: string[]): void;
	/** The keys of projects whose facts are all gone. */
	dropKeys(projects: string[]): void;
	/**
	 * The facts the owner asked for that outlive what `what` deletes lose what points into it: the link, the quote and, for a
	 * computer's deletion, the computer.
	 */
	unlink(what: FactRemoval): void;
	/** The same for facts that point into these sessions; for a deletion that is applied again. */
	unlinkSessions(sessions: string[]): void;
	/**
	 * The keep time takes these sessions: facts stay, and those nobody asked for lose the sentence they quoted from them.
	 */
	unquote(sessions: string[]): void;
	/** `matching`, `delete`, `unlink` and, for a whole project, its key. Returns what went. */
	removeFor(what: FactRemoval): string[];
	/** Told the ids of what changed. */
	onChange(listener: (ids: string[]) => void): () => void;
}

export interface FactsDeps {
	db: Db;
	keys: FactKeys;
	clock: () => number;
	/** Writes down a deletion before it happens; false: it could not, and nothing is deleted. */
	record?: (decision: Decision) => boolean;
	mirror?: NoteMirror;
	/** After `delete` and `removeFor`: takes the copies of these facts that lie elsewhere. */
	forgotten?: (facts: { id: string; noteId: string | null }[]) => void;
	/** Knows a deleted or wrong fact again by a keyed hash of it: no word is kept. */
	marks?: {
		of(value: string): string;
		/** `since`: typed then, so only what was deleted or marked wrong later counts, or is marked wrong. */
		gone(marks: string[], since?: number): boolean;
	};
	newId?: () => string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

type Row = typeof memoryFact.$inferSelect;

/** How far each level is trusted: a sentence seen in a conversation no more than a guess. */
const RANK: Record<MemoryFactLevel, number> = {
	guess: 0,
	seen: 0,
	said: 1,
	owner: 2,
};
/**
 * A fact the owner wrote in neod or asked it to remember: with the `/neo-remember` command, or in typed words that a
 * memory tool took down (a tool's fact without them is a guess). It outlives the conversations it came from.
 */
const askedFor = (fact: { origin: MemoryFactOrigin; level: MemoryFactLevel }) =>
	fact.origin === "app" ||
	fact.origin === "command" ||
	((fact.origin === "assistant" || fact.origin === "claude") &&
		memoryFactTold(fact.level));
/** `askedFor` as a condition on the rows. A moved note stays too: it is the owner's list. */
export const factAskedFor = () =>
	or(
		inArray(memoryFact.origin, ["app", "command", "note"]),
		and(
			inArray(memoryFact.origin, ["assistant", "claude"]),
			inArray(memoryFact.level, ["owner", "said"]),
		),
	) as SQL;
/** Facts that neod drew itself, from a session, a chat or imported notes. */
const DRAWN = new Set<MemoryFactOrigin>(["session", "chat", "import"]);
/**
 * A fact of no project that somebody wrote (the owner, or the Assistant on request) is in the Assistant's list: a drawing
 * neither changes nor replaces it.
 */
const written = (project: string | null, origin: MemoryFactOrigin) =>
	project === null && !DRAWN.has(origin);
/** Who writes a fact that also belongs in the old list: a person or the Assistant, never a drawing. */
const MIRRORED = new Set<MemoryFactOrigin>([
	"note",
	"app",
	"assistant",
	"claude",
	"command",
]);
const PAGE_MAX = 200;
const NONCE = 12;
const TAG = 16;

/** What of a fact is sealed. */
interface Content {
	text: string;
	quote: string | null;
	title?: string;
}

function seal(key: Buffer, id: string, content: Content): Buffer {
	const nonce = randomBytes(NONCE);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(id));
	return Buffer.concat([
		nonce,
		cipher.update(JSON.stringify(content), "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}

function unseal(key: Buffer, id: string, sealed: Buffer): Content {
	const decipher = createDecipheriv(
		"aes-256-gcm",
		key,
		sealed.subarray(0, NONCE),
	);
	decipher.setAAD(Buffer.from(id));
	decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
	return JSON.parse(
		Buffer.concat([
			decipher.update(sealed.subarray(NONCE, sealed.length - TAG)),
			decipher.final(),
		]).toString("utf8"),
	);
}

const hashOf = (key: Buffer, text: string) =>
	createHmac("sha256", key).update(text.toLowerCase()).digest("hex");

const columnsOf = (source: MemoryFactSource) => ({
	sessionId: source.type === "session" ? source.session : null,
	number: source.type === "session" ? source.number : null,
	stored: source.type === "session" ? source.stored : null,
	deviceId: source.type === "chat" ? null : (source.device ?? null),
	chatId: source.type === "chat" ? source.chat : null,
	messageId: source.type === "chat" ? source.message : null,
});

function sourceOf(row: Row): MemoryFactSource {
	if (row.sessionId && row.number && row.deviceId)
		return {
			type: "session",
			session: row.sessionId,
			number: row.number,
			device: row.deviceId,
			stored: row.stored ?? true,
		};
	if (row.chatId && row.messageId)
		return { type: "chat", chat: row.chatId, message: row.messageId };
	return { type: "none", ...(row.deviceId ? { device: row.deviceId } : {}) };
}

/** The computer a fact came from; none: the owner's, or a chat's. */
export const factDevice = (fact: MemoryFact): string | undefined =>
	fact.source.type === "chat" ? undefined : fact.source.device;

const inProject = (project: string | null) =>
	project === null
		? isNull(memoryFact.projectId)
		: eq(memoryFact.projectId, project);

/**
 * Where a fact that had given way to one that now goes belongs after that: to the first of the chain that stays. Where
 * none does, it stays replaced: deleting never brings an older fact back.
 */
function takenOver(db: Db, ids: string[]) {
	const gone = new Set(ids);
	const rowOf = (id: string) =>
		db.select().from(memoryFact).where(eq(memoryFact.id, id)).get();
	const out: { id: string; from: string; to: string }[] = [];
	for (const from of ids) {
		const forerunners = db
			.select({ id: memoryFact.id })
			.from(memoryFact)
			.where(
				and(eq(memoryFact.replacedBy, from), eq(memoryFact.state, "replaced")),
			)
			.all();
		for (const { id } of forerunners) {
			if (gone.has(id)) continue;
			const seen = new Set<string>();
			let at = rowOf(from);
			while (at && gone.has(at.id) && at.replacedBy && !seen.has(at.id)) {
				seen.add(at.id);
				at = rowOf(at.replacedBy);
			}
			if (at && !gone.has(at.id)) out.push({ id, from, to: at.id });
		}
	}
	return out;
}

/** Takes rows out, and what pointed at them. The caller has noted it and runs this in a transaction. */
export function dropFactRows(
	db: Db,
	ids: string[],
	dropNote: (noteId: string) => void,
): void {
	for (const { id, from, to } of takenOver(db, ids)) {
		db.update(memoryFact)
			.set({ replacedBy: to })
			.where(eq(memoryFact.id, id))
			.run();
		db.update(memoryFact)
			.set({ replaces: id })
			.where(and(eq(memoryFact.id, to), eq(memoryFact.replaces, from)))
			.run();
	}
	for (const id of ids) {
		const row = db
			.select({ noteId: memoryFact.noteId })
			.from(memoryFact)
			.where(eq(memoryFact.id, id))
			.get();
		if (!row) continue;
		if (row.noteId) dropNote(row.noteId);
		db.delete(memoryFact).where(eq(memoryFact.id, id)).run();
		for (const column of ["replaces", "replacedBy", "contradicts"] as const)
			db.update(memoryFact)
				.set({ [column]: null })
				.where(eq(memoryFact[column], id))
				.run();
	}
}

/** A sentence as it is known again: capitals, spacing and the marks around it aside. */
const plainly = (value: string) =>
	value
		.toLowerCase()
		.replace(/[\s\p{Cf}]+/gu, " ")
		.replace(/^[\s"'“”„.,;:!?…-]+|[\s"'“”„.,;:!?…-]+$/g, "");

export function createFacts(deps: FactsDeps): Facts {
	const { db, keys, clock, mirror, log } = deps;

	/**
	 * What a fact is known again by: its words, the sentence it quotes and, for a drawn one, its kind and the message it was
	 * drawn from (its computer and time, which a conversation keeps when the database is an older one).
	 */
	function marksOf(
		project: string | null,
		content: { text: string; quote: string | null },
		drawnFrom: { device: string; at: number; kind: string } | null,
	): string[] {
		const marks = deps.marks;
		if (!marks) return [];
		return [
			...[content.text, ...(content.quote ? [content.quote] : [])].map(
				(value) => marks.of(`text\n${project ?? ""}\n${plainly(value)}`),
			),
			...(drawnFrom
				? [
						marks.of(
							`row\n${project}\n${drawnFrom.device}\n${drawnFrom.at}\n${drawnFrom.kind}`,
						),
					]
				: []),
		];
	}
	const marksOfRow = (row: Row): string[] => {
		const fact = toFact(row);
		return fact
			? marksOf(
					row.projectId,
					fact,
					row.origin === "session" && row.sessionId && row.deviceId
						? { device: row.deviceId, at: row.happenedAt, kind: row.kind }
						: null,
				)
			: [];
	};
	/** Writes a decision down before it takes effect. */
	function note(decision: Decision) {
		if (deps.record && !deps.record(decision))
			throw new NeoError(
				"UNAVAILABLE",
				"This cannot be noted down, so nothing was changed",
			);
	}
	const newId = deps.newId ?? randomUUID;
	const listeners = new Set<(ids: string[]) => void>();

	const rowOf = (id: string) =>
		db.select().from(memoryFact).where(eq(memoryFact.id, id)).get();
	const must = (id: string) => {
		const row = rowOf(id);
		if (!row) throw new NeoError("NOT_FOUND", "No such fact");
		return row;
	};
	const set = (id: string, values: Partial<Row>) =>
		void db
			.update(memoryFact)
			.set({ ...values, updatedAt: clock() })
			.where(eq(memoryFact.id, id))
			.run();

	function toFact(row: Row): MemoryFact | null {
		const key = keys.get(row.projectId);
		if (!key) {
			log?.("memory: a fact has no key", { id: row.id });
			return null;
		}
		let content: Content;
		try {
			content = unseal(key, row.id, row.sealed);
		} catch {
			log?.("memory: a fact cannot be read", { id: row.id });
			return null;
		}
		return {
			id: row.id,
			project: row.projectId,
			kind: row.kind,
			text: content.text,
			quote: content.quote,
			...(content.title && { title: content.title }),
			level: row.level,
			state: row.state,
			origin: row.origin,
			pinned: row.pinned,
			happenedAt: row.happenedAt,
			endedAt: row.endedAt,
			replaces: row.replaces,
			replacedBy: row.replacedBy,
			contradicts: row.contradicts,
			source: sourceOf(row),
			createdAt: row.createdAt,
		};
	}

	const mirrorable = (row: Row) =>
		row.projectId === null && MIRRORED.has(row.origin);

	/** Makes the old list agree with one fact. */
	function reflect(id: string) {
		const row = rowOf(id);
		if (!mirror || !row) return;
		const mirrored = row.state === "current" && mirrorable(row);
		const fact = mirrored ? toFact(row) : null;
		if (mirrored && !(fact && heldBack(fact))) {
			const noteId = row.noteId ?? newId();
			if (!row.noteId) set(id, { noteId });
			if (fact) mirror.put(noteId, fact);
		} else if (row.noteId) {
			mirror.drop(row.noteId);
			// held back: the link goes too, or a later start would take the missing note for one the owner removed
			if (mirrored) set(id, { noteId: null });
		}
	}

	/** A successor keeps the place its forerunner had in the old list. */
	function handOver(from: string, to: string) {
		const [old, next] = [rowOf(from), rowOf(to)];
		if (!old?.noteId || !next || !mirrorable(next)) return;
		if (next.noteId) mirror?.drop(next.noteId);
		set(from, { noteId: null });
		set(to, { noteId: old.noteId });
	}

	function changed(ids: string[]) {
		if (ids.length === 0) return;
		for (const listener of listeners)
			try {
				listener(ids);
			} catch {
				log?.("memory: a listener of facts failed", { count: ids.length });
			}
	}

	/** One change, all of it or none; listeners hear of it afterwards. */
	function change<T>(task: (touched: Set<string>) => T): T {
		const touched = new Set<string>();
		const result = db.transaction(() => task(touched));
		changed([...touched]);
		return result;
	}

	function lineOf(value: string): string {
		const text = memoryLine(value);
		if (text === "") throw new NeoError("INVALID", "The fact is empty.");
		if ([...text].length > MEMORY_FACT_TEXT_MAX)
			throw new NeoError(
				"INVALID",
				`The fact is too long: at most ${MEMORY_FACT_TEXT_MAX} characters.`,
			);
		return text;
	}

	/** `old` gives way to `next`. */
	function supersede(old: string, next: string, at: number) {
		set(old, { state: "replaced", replacedBy: next, endedAt: at });
		handOver(old, next);
		reflect(old);
	}

	function insert(
		input: FactInput,
		touched: Set<string>,
	): { outcome: FactOutcome; id: string | null } {
		const text = lineOf(input.text);
		const keepsQuote = !(
			input.source.type === "session" && !input.source.stored
		);
		const said = memoryLine(input.quote ?? "") || null;
		if (said && [...said].length > MEMORY_FACT_QUOTE_MAX)
			throw new NeoError("INVALID", "The quote is too long.");
		const wording = memoryLine(input.title ?? "");
		const secret = [
			input.text,
			text,
			input.quote ?? "",
			said ?? "",
			input.title ?? "",
			wording,
		].some((value) => removeSecrets(value).removed > 0);
		if (secret) return { outcome: "secret", id: null };
		const quote = keepsQuote ? said : null;
		// noted now, also where the quote is not kept or goes later
		const level: MemoryFactLevel =
			input.level === "guess" && said !== null ? "seen" : input.level;
		const title =
			memoryFactTold(level) && wording !== "" && wording !== text
				? wording
				: undefined;
		const content = { text, quote, ...(title && { title }) };

		const key = keys.ensure(input.project);
		const hash = hashOf(key, text);
		const same = db
			.select()
			.from(memoryFact)
			.where(and(inProject(input.project), eq(memoryFact.hash, hash)))
			.all();
		// what one computer sends is its own fact: it neither takes over nor hides behind another's
		const device =
			input.source.type === "chat" ? undefined : input.source.device;
		const known = input.noteId
			? undefined
			: same.find(
					(row) =>
						row.state === "current" &&
						(device === undefined || row.deviceId === device) &&
						(!input.apart ||
							(row.id === input.replaces &&
								row.kind === input.kind &&
								toFact(row)?.text === text)),
				);
		if (!known && !input.noteId && input.level !== "owner") {
			if (same.some((row) => row.state === "wrong"))
				return { outcome: "refused-wrong", id: null };
			const drawnFrom =
				DRAWN.has(input.origin) && input.source.type === "session"
					? {
							device: input.source.device,
							at: input.happenedAt,
							kind: input.kind,
						}
					: null;
			// what the owner typed again after they deleted it is theirs to say anew
			const since =
				level !== "said"
					? undefined
					: (input.typedAt ??
						(drawnFrom === null ? undefined : input.happenedAt));
			if (
				deps.marks?.gone(
					marksOf(input.project, { text, quote: said }, drawnFrom),
					since,
				)
			)
				return { outcome: "refused-deleted", id: null };
		}

		const named = input.replaces ? rowOf(input.replaces) : undefined;
		const target =
			named?.state === "current" &&
			named.projectId === input.project &&
			named.id !== known?.id
				? named
				: undefined;
		// without a click (only the app's own page is one) nothing takes the place of what was said or written
		const may =
			!!target &&
			!(DRAWN.has(input.origin) && written(input.project, target.origin)) &&
			(input.origin === "app" || RANK[target.level] === 0) &&
			input.happenedAt >= target.happenedAt;

		const id = known?.id ?? newId();
		if (known) {
			// trusted more now, or asked for now what was only noticed before
			const asked =
				askedFor({ origin: input.origin, level }) && !askedFor(known);
			const keeps =
				DRAWN.has(input.origin) && written(input.project, known.origin);
			// a guess that now has its sentence is more than it was, though trusted the same
			const better =
				RANK[level] > RANK[known.level] ||
				(level === "seen" && known.level === "guess");
			if (!keeps && (better || asked)) {
				set(id, {
					level: better ? level : known.level,
					origin: input.origin,
					...columnsOf(input.source),
					sealed: seal(key, id, content),
				});
				touched.add(id);
			}
		} else {
			const now = clock();
			db.insert(memoryFact)
				.values({
					id,
					projectId: input.project,
					kind: input.kind,
					level,
					state: "current",
					origin: input.origin,
					sealed: seal(key, id, content),
					hash,
					happenedAt: input.happenedAt,
					contradicts: target && !may ? target.id : null,
					...columnsOf(input.source),
					noteId: input.noteId ?? null,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			touched.add(id);
		}
		if (target && may) {
			set(id, { replaces: target.id });
			supersede(target.id, id, input.happenedAt);
			touched.add(id).add(target.id);
		}
		reflect(id);
		const outcome = known
			? "known"
			: target && !may
				? "contradiction"
				: "added";
		return { outcome, id };
	}

	const factOf = (id: string) => toFact(must(id)) as MemoryFact;

	/** Notes the deletion of these facts; with `marks` what they are known again by, so that they do not come back. */
	function record(ids: string[], marks = false) {
		for (const id of ids) {
			const own = marks ? marksOfRow(must(id)) : [];
			if (
				deps.record &&
				!deps.record({
					kind: "fact",
					id,
					at: clock(),
					...(own.length > 0 && { marks: own }),
				})
			)
				throw new NeoError(
					"UNAVAILABLE",
					"This cannot be noted down, so nothing was deleted",
				);
		}
	}

	const existing = (ids: string[]) => ids.filter((id) => !!rowOf(id));

	function dropRows(ids: string[]) {
		const there = existing(ids);
		if (there.length === 0) return;
		change((touched) => {
			const relinked = takenOver(db, there);
			dropFactRows(db, there, (noteId) => mirror?.drop(noteId));
			for (const id of there) touched.add(id);
			for (const { id } of relinked) touched.add(id);
		});
		// the log of the database holds the old pages until here
		db.$client.pragma("wal_checkpoint(TRUNCATE)");
	}

	/** Every fact that stands on what `what` deletes, whoever wrote it. */
	function reached(what: FactRemoval): SQL | undefined {
		if ("forget" in what) return eq(memoryFact.projectId, what.forget);
		if ("chat" in what) return eq(memoryFact.chatId, what.chat);
		if ("facts" in what) return inArray(memoryFact.id, what.facts);
		switch (what.by) {
			case "project":
				return and(
					eq(memoryFact.projectId, what.project),
					what.devices && inArray(memoryFact.deviceId, what.devices),
				);
			case "device":
				return eq(memoryFact.deviceId, what.device);
			case "age": {
				const before = monthsBefore(clock(), what.months);
				const ids = () =>
					db.select({ id: memorySession.id }).from(memorySession);
				return and(
					isNotNull(memoryFact.deviceId),
					or(
						inArray(
							memoryFact.sessionId,
							ids().where(lt(memorySession.lastAt, before)),
						),
						// no conversation is kept of it: by when it happened
						and(
							or(
								isNull(memoryFact.sessionId),
								notInArray(memoryFact.sessionId, ids()),
							),
							lt(memoryFact.happenedAt, before),
						),
					),
				);
			}
			case "everything":
				return isNotNull(memoryFact.projectId);
		}
	}

	/** A project's deletion takes everything of it; every other one leaves what the owner asked for. */
	const takesAll = (what: FactRemoval) =>
		"forget" in what ||
		(!("chat" in what) &&
			!("facts" in what) &&
			what.by === "project" &&
			!what.devices);

	const removalWhere = (what: FactRemoval): SQL | undefined =>
		takesAll(what) ? reached(what) : and(reached(what), not(factAskedFor()));

	/** The row's content sealed anew without its quote; nothing when there is none or it cannot be read. */
	function withoutQuote(row: Row): Buffer | undefined {
		const key = keys.get(row.projectId);
		const fact = key && toFact(row);
		return key && fact && fact.quote !== null
			? seal(key, row.id, {
					text: fact.text,
					quote: null,
					...(fact.title && { title: fact.title }),
				})
			: undefined;
	}

	/** The log of the database holds the old pages until here; inside a caller's transaction it cannot be emptied yet. */
	function checkpoint() {
		if (!db.$client.inTransaction)
			db.$client.pragma("wal_checkpoint(TRUNCATE)");
	}

	/** Takes the link and the quote from these rows; with `device` the computer too. */
	function strip(rows: Row[], device: (row: Row) => boolean) {
		if (rows.length === 0) return;
		change((touched) => {
			for (const row of rows) {
				const gone = device(row) && row.deviceId !== null;
				if (!row.sessionId && !row.chatId && !gone) continue;
				const sealed = withoutQuote(row);
				set(row.id, {
					sessionId: null,
					number: null,
					stored: null,
					chatId: null,
					messageId: null,
					...(gone && { deviceId: null }),
					...(sealed && { sealed }),
				});
				touched.add(row.id);
			}
		});
		checkpoint();
	}

	function unlink(what: FactRemoval) {
		// a fact of an imported note holds no link into a conversation
		if (takesAll(what) || "forget" in what || "facts" in what) return;
		const rows = db
			.select()
			.from(memoryFact)
			.where(
				and(
					reached(what),
					factAskedFor(),
					// "everything" leaves the chats, so a link into one stays
					!("chat" in what) && what.by === "everything"
						? isNotNull(memoryFact.sessionId)
						: undefined,
				),
			)
			.all();
		const ofComputer =
			!("chat" in what) &&
			(what.by === "device" || (what.by === "project" && !!what.devices));
		strip(rows, () => ofComputer);
	}

	const matching = (what: FactRemoval) =>
		db
			.select({ id: memoryFact.id })
			.from(memoryFact)
			.where(removalWhere(what))
			.all()
			.map((row) => row.id);

	/** The projects whose facts go as a whole with `what`. */
	function wholeProjects(what: FactRemoval): string[] {
		if ("forget" in what) return [what.forget];
		if ("chat" in what || "facts" in what) return [];
		if (what.by === "project") return what.devices ? [] : [what.project];
		if (what.by !== "everything") return [];
		return db
			.selectDistinct({ id: memoryFact.projectId })
			.from(memoryFact)
			.where(isNotNull(memoryFact.projectId))
			.all()
			.map((row) => row.id as string);
	}

	const dropKeys = (projects: string[]) => {
		for (const project of projects) {
			const left = db
				.select({ id: memoryFact.id })
				.from(memoryFact)
				.where(eq(memoryFact.projectId, project))
				.limit(1)
				.get();
			// what stays is sealed with it
			if (!left) keys.remove(project);
		}
	};

	return {
		add(input) {
			return change((touched) => {
				const { outcome, id } = insert(input, touched);
				return { outcome, fact: id === null ? null : factOf(id) };
			});
		},

		get(id) {
			const row = rowOf(id);
			const fact = row && toFact(row);
			if (!row || !fact) return null;
			const seen = new Map([[row.id, row]]);
			// every fact linked to it by a replacement, in either direction
			for (const at of seen.values()) {
				const linked = db
					.select()
					.from(memoryFact)
					.where(
						or(
							eq(memoryFact.replaces, at.id),
							eq(memoryFact.replacedBy, at.id),
							inArray(
								memoryFact.id,
								[at.replaces, at.replacedBy].filter((v) => v !== null),
							),
						),
					)
					.all();
				for (const next of linked)
					if (!seen.has(next.id)) seen.set(next.id, next);
			}
			seen.delete(id);
			const history = [...seen.values()]
				.sort((a, b) => a.happenedAt - b.happenedAt)
				.map(toFact)
				.filter((f) => f !== null);
			return { fact, history };
		},

		list(filter) {
			const limit = Math.min(filter.limit ?? MEMORY_FACTS_PAGE, PAGE_MAX);
			const scope =
				filter.projects === null
					? filter.everywhere
						? undefined
						: isNotNull(memoryFact.projectId)
					: (or(
							filter.projects.length > 0
								? inArray(memoryFact.projectId, filter.projects)
								: undefined,
							filter.everywhere ? isNull(memoryFact.projectId) : undefined,
						) ?? sql`0`);
			const [at = "", after = ""] = (filter.cursor ?? "").split(" ");
			const found = db
				.select()
				.from(memoryFact)
				.where(
					and(
						scope,
						filter.kind && eq(memoryFact.kind, filter.kind),
						filter.level && eq(memoryFact.level, filter.level),
						filter.state && eq(memoryFact.state, filter.state),
						filter.device ? eq(memoryFact.deviceId, filter.device) : undefined,
						filter.session
							? eq(memoryFact.sessionId, filter.session)
							: undefined,
						filter.chat ? eq(memoryFact.chatId, filter.chat) : undefined,
						filter.since === undefined
							? undefined
							: gte(memoryFact.createdAt, filter.since),
						filter.happened &&
							and(
								gte(memoryFact.happenedAt, filter.happened.from),
								lt(memoryFact.happenedAt, filter.happened.to),
							),
						after
							? or(
									lt(memoryFact.happenedAt, Number(at)),
									and(
										eq(memoryFact.happenedAt, Number(at)),
										lt(memoryFact.id, after),
									),
								)
							: undefined,
					),
				)
				.orderBy(desc(memoryFact.happenedAt), desc(memoryFact.id))
				.limit(limit + 1)
				.all();
			const page = found.slice(0, limit);
			const last = page.at(-1);
			return {
				facts: page.map(toFact).filter((f) => f !== null),
				...(found.length > limit && last
					? { cursor: `${last.happenedAt} ${last.id}` }
					: {}),
			};
		},

		changed(project, after, limit) {
			return db
				.select()
				.from(memoryFact)
				.where(
					and(
						eq(memoryFact.projectId, project),
						after
							? or(
									gt(memoryFact.updatedAt, after.at),
									and(
										eq(memoryFact.updatedAt, after.at),
										gt(memoryFact.id, after.id),
									),
								)
							: undefined,
					),
				)
				.orderBy(asc(memoryFact.updatedAt), asc(memoryFact.id))
				.limit(limit)
				.all()
				.map((row) => ({ id: row.id, at: row.updatedAt, fact: toFact(row) }));
		},

		correct(id, text, kind) {
			return change((touched) => {
				const old = must(id);
				if (old.state !== "current")
					throw new NeoError("CONFLICT", "This fact is not current any more.");
				// the kind alone says nothing about who said it: level and origin stay
				if (lineOf(text) === toFact(old)?.text) {
					if (kind && kind !== old.kind) {
						set(id, { kind });
						reflect(id);
						touched.add(id);
					}
					return factOf(id);
				}
				const done = insert(
					{
						project: old.projectId,
						kind: kind ?? old.kind,
						text,
						level: "owner",
						origin: "app",
						source: { type: "none" },
						happenedAt: Math.max(clock(), old.happenedAt),
						replaces: old.id,
						// the owner's wording stands for itself, also when another fact says the same
						apart: true,
					},
					touched,
				);
				if (done.id === null)
					throw new NeoError(
						"INVALID",
						"It looks like a key or password, so it was not stored.",
					);
				// noted once nothing can refuse it any more, or the next start would end what is still current
				note({ kind: "ended", id, at: clock() });
				if (old.pinned) set(done.id, { pinned: true });
				return factOf(done.id);
			});
		},

		markWrong(ids) {
			change((touched) => {
				for (const id of ids) {
					const row = rowOf(id);
					if (!row || row.state === "wrong") continue;
					const successor = row.replacedBy;
					const marks = marksOfRow(row);
					note({
						kind: "wrong",
						id,
						at: clock(),
						...(marks.length > 0 && { marks }),
					});
					set(id, { state: "wrong", endedAt: row.endedAt ?? clock() });
					touched.add(id);
					const forerunners = db
						.select({ id: memoryFact.id })
						.from(memoryFact)
						.where(
							and(
								eq(memoryFact.replacedBy, id),
								eq(memoryFact.state, "replaced"),
							),
						)
						.all();
					for (const forerunner of forerunners) {
						if (successor) {
							// something newer stands already: the older one stays replaced, now by that
							set(forerunner.id, { replacedBy: successor });
							if (rowOf(successor)?.replaces === id)
								set(successor, { replaces: forerunner.id });
						} else {
							// back, and not confirmed: the owner has not said of this one that it holds now
							note({
								kind: "current",
								id: forerunner.id,
								at: clock(),
								seen: true,
							});
							set(forerunner.id, {
								state: "current",
								level:
									rowOf(forerunner.id)?.level === "guess" ? "guess" : "seen",
								endedAt: null,
								replacedBy: null,
							});
							handOver(id, forerunner.id);
							reflect(forerunner.id);
						}
						touched.add(forerunner.id);
					}
					reflect(id);
				}
			});
		},

		restore(id) {
			return change((touched) => {
				const row = must(id);
				if (row.state === "current") return factOf(id);
				note({ kind: "current", id, at: clock() });
				const successor = row.replacedBy ? rowOf(row.replacedBy) : undefined;
				set(id, { state: "current", endedAt: null, replacedBy: null });
				touched.add(id);
				if (successor) {
					// both stand now, and the app says that they disagree
					set(successor.id, {
						contradicts: id,
						...(successor.replaces === id ? { replaces: null } : {}),
					});
					touched.add(successor.id);
				} else if (row.state === "wrong" && row.replaces) {
					const old = rowOf(row.replaces);
					if (old?.state === "current") {
						supersede(old.id, id, clock());
						touched.add(old.id);
					}
				}
				reflect(id);
				return factOf(id);
			});
		},

		replace(oldId, byId) {
			change((touched) => {
				const [old, by] = [must(oldId), must(byId)];
				if (
					old.id === by.id ||
					old.projectId !== by.projectId ||
					old.state !== "current" ||
					by.state !== "current"
				)
					throw new NeoError(
						"INVALID",
						"Only two current facts of one project can be joined.",
					);
				set(by.id, {
					replaces: by.replaces ?? old.id,
					contradicts: by.contradicts === old.id ? null : by.contradicts,
				});
				if (old.contradicts === by.id) set(old.id, { contradicts: null });
				note({ kind: "ended", id: old.id, at: clock() });
				supersede(old.id, by.id, clock());
				reflect(by.id);
				touched.add(old.id).add(by.id);
			});
		},

		end(id) {
			change((touched) => {
				if (must(id).state !== "current") return;
				set(id, { state: "replaced", endedAt: clock(), replacedBy: null });
				reflect(id);
				touched.add(id);
			});
		},

		confirm(id) {
			return change((touched) => {
				const row = must(id);
				if (row.state !== "current")
					throw new NeoError("CONFLICT", "This fact is not current any more.");
				const against = row.contradicts ? rowOf(row.contradicts) : undefined;
				const gives = against?.state === "current" ? against : undefined;
				set(id, {
					level: "owner",
					contradicts: null,
					...(gives && { replaces: gives.id }),
				});
				if (gives) {
					note({ kind: "ended", id: gives.id, at: clock() });
					supersede(gives.id, id, clock());
					touched.add(gives.id);
				}
				reflect(id);
				touched.add(id);
				return factOf(id);
			});
		},

		pin(id, on) {
			change((touched) => {
				must(id);
				set(id, { pinned: on });
				touched.add(id);
			});
		},

		delete(ids) {
			const there = existing(ids);
			record(there, true);
			const gone = there.map((id) => ({ id, noteId: must(id).noteId }));
			dropRows(there);
			if (gone.length > 0) deps.forgotten?.(gone);
		},

		matching,
		count: (what) => matching(what).length,
		projectsOf: (ids) => [
			...new Set(
				ids.flatMap((id) => {
					const project = rowOf(id)?.projectId;
					return project ? [project] : [];
				}),
			),
		],
		drop: dropRows,
		dropKeys,
		unlink,
		unquote(sessions) {
			if (sessions.length === 0) return;
			change((touched) => {
				const rows = db
					.select()
					.from(memoryFact)
					.where(
						and(inArray(memoryFact.sessionId, sessions), not(factAskedFor())),
					)
					.all();
				for (const row of rows) {
					const sealed = withoutQuote(row);
					if (!sealed) continue;
					set(row.id, { sealed });
					touched.add(row.id);
				}
			});
			checkpoint();
		},
		unlinkSessions(sessions) {
			if (sessions.length === 0) return;
			strip(
				db
					.select()
					.from(memoryFact)
					.where(and(inArray(memoryFact.sessionId, sessions), factAskedFor()))
					.all(),
				() => false,
			);
		},

		removeFor(what) {
			const projects = wholeProjects(what);
			const ids = matching(what);
			record(ids);
			const gone = ids.map((id) => ({ id, noteId: rowOf(id)?.noteId ?? null }));
			dropRows(ids);
			// whichever way they go, their copies in chats go too
			if (gone.length > 0) deps.forgotten?.(gone);
			unlink(what);
			dropKeys(projects);
			return ids;
		},

		onChange(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

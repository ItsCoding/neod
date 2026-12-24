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
	memoryLine,
	NeoError,
	removeSecrets,
} from "@neo/shared";
import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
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

// Facts and their history. The text and the quote are sealed with the project's fact key before they reach the database, and
// nothing here puts either into a log, an error or a listener. How far a fact is trusted is given by the caller's code; here
// only its consequences hold: what may replace what, and what comes back when something turns out wrong.

export interface FactInput {
	project: string | null;
	kind: MemoryFactKind;
	text: string;
	quote?: string | null;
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
}

export type FactOutcome =
	"added" | "known" | "refused-wrong" | "contradiction" | "secret";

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
	session?: string;
	chat?: string;
	cursor?: string;
	limit?: number;
}

/** What a deletion takes of the facts. */
export type FactRemoval = MemoryDelete | { forget: string } | { chat: string };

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
	/** The owner's text: a new `owner` fact, the old one `replaced`. */
	correct(id: string, text: string): MemoryFact;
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
	/** `matching`, `delete` and, for a whole project, its key. Returns what went. */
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
	newId?: () => string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

type Row = typeof memoryFact.$inferSelect;

const RANK: Record<MemoryFactLevel, number> = { guess: 0, said: 1, owner: 2 };
/** Who writes a fact that also belongs in the old list: a person or the Assistant, never a drawing. */
const MIRRORED = new Set<MemoryFactOrigin>([
	"note",
	"app",
	"assistant",
	"command",
]);
const PAGE_MAX = 200;
const NONCE = 12;
const TAG = 16;

function seal(
	key: Buffer,
	id: string,
	content: { text: string; quote: string | null },
): Buffer {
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

function unseal(
	key: Buffer,
	id: string,
	sealed: Buffer,
): { text: string; quote: string | null } {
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

const inProject = (project: string | null) =>
	project === null
		? isNull(memoryFact.projectId)
		: eq(memoryFact.projectId, project);

/** Takes rows out, and what pointed at them. The caller has noted it and runs this in a transaction. */
export function dropFactRows(
	db: Db,
	ids: string[],
	dropNote: (noteId: string) => void,
): void {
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

export function createFacts(deps: FactsDeps): Facts {
	const { db, keys, clock, mirror, log } = deps;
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
		let content: { text: string; quote: string | null };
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
		if (row.state === "current" && mirrorable(row)) {
			const noteId = row.noteId ?? newId();
			if (!row.noteId) set(id, { noteId });
			const fact = toFact(row);
			if (fact) mirror.put(noteId, fact);
		} else if (row.noteId) mirror.drop(row.noteId);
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
		const secret = [input.text, text, input.quote ?? "", said ?? ""].some(
			(value) => removeSecrets(value).removed > 0,
		);
		if (secret) return { outcome: "secret", id: null };
		const quote = keepsQuote ? said : null;

		const key = keys.ensure(input.project);
		const hash = hashOf(key, text);
		const same = db
			.select()
			.from(memoryFact)
			.where(and(inProject(input.project), eq(memoryFact.hash, hash)))
			.all();
		const known = input.noteId
			? undefined
			: same.find(
					(row) =>
						row.state === "current" &&
						(!input.apart ||
							(row.id === input.replaces && toFact(row)?.text === text)),
				);
		if (!known && !input.noteId && input.level !== "owner")
			if (same.some((row) => row.state === "wrong"))
				return { outcome: "refused-wrong", id: null };

		const named = input.replaces ? rowOf(input.replaces) : undefined;
		const target =
			named?.state === "current" &&
			named.projectId === input.project &&
			named.id !== known?.id
				? named
				: undefined;
		const may =
			!!target &&
			RANK[input.level] >= RANK[target.level] &&
			input.happenedAt >= target.happenedAt;

		const id = known?.id ?? newId();
		if (known) {
			if (RANK[input.level] > RANK[known.level]) {
				set(id, {
					level: input.level,
					origin: input.origin,
					...columnsOf(input.source),
					sealed: seal(key, id, { text, quote }),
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
					level: input.level,
					state: "current",
					origin: input.origin,
					sealed: seal(key, id, { text, quote }),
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

	function record(ids: string[]) {
		for (const id of ids)
			if (deps.record && !deps.record({ kind: "fact", id, at: clock() }))
				throw new NeoError(
					"UNAVAILABLE",
					"This cannot be noted down, so nothing was deleted",
				);
	}

	const existing = (ids: string[]) => ids.filter((id) => !!rowOf(id));

	function dropRows(ids: string[]) {
		const there = existing(ids);
		if (there.length === 0) return;
		change((touched) => {
			dropFactRows(db, there, (noteId) => mirror?.drop(noteId));
			for (const id of there) touched.add(id);
		});
		// the log of the database holds the old pages until here
		db.$client.pragma("wal_checkpoint(TRUNCATE)");
	}

	function removalWhere(what: FactRemoval): SQL | undefined {
		if ("forget" in what) return eq(memoryFact.projectId, what.forget);
		if ("chat" in what)
			return and(
				eq(memoryFact.chatId, what.chat),
				eq(memoryFact.origin, "chat"),
			);
		// what the owner wrote in the app stays, unless the whole project's data goes
		const notFromApp = ne(memoryFact.origin, "app");
		switch (what.by) {
			case "project":
				return and(
					eq(memoryFact.projectId, what.project),
					what.devices &&
						and(inArray(memoryFact.deviceId, what.devices), notFromApp),
				);
			case "device":
				return and(eq(memoryFact.deviceId, what.device), notFromApp);
			case "age": {
				const before = monthsBefore(clock(), what.months);
				const ids = () =>
					db.select({ id: memorySession.id }).from(memorySession);
				return and(
					isNotNull(memoryFact.deviceId),
					notFromApp,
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
		if ("chat" in what) return [];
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
		for (const project of projects) keys.remove(project);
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

		correct(id, text) {
			return change((touched) => {
				const old = must(id);
				if (old.state !== "current")
					throw new NeoError("CONFLICT", "This fact is not current any more.");
				const done = insert(
					{
						project: old.projectId,
						kind: old.kind,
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
							set(forerunner.id, {
								state: "current",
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
			record(there);
			dropRows(there);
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

		removeFor(what) {
			const projects = wholeProjects(what);
			const ids = matching(what);
			record(ids);
			dropRows(ids);
			dropKeys(projects);
			return ids;
		},

		onChange(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

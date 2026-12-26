import { randomUUID } from "node:crypto";
import {
	MEMORY_NOTE_REPLACES_MAX,
	type MemoryNote,
	type MemoryNoteBy,
	MemoryNoteKind,
	type MemoryRunningSummary,
	NeoError,
	notedLine,
} from "@neo/shared";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gte,
	inArray,
	lte,
	ne,
	notInArray,
	type SQL,
	sql,
} from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryImported,
	memoryNoteCounter,
	memoryNoteNumber,
	memoryNoteReplaced,
	memoryProject,
	memoryRunningNote,
	memoryRunningSummary,
} from "../../db/schema.js";
import type { Decision, DecisionLog } from "../decisions.js";
import type { ProjectKeys } from "../keys.js";
import type { Removing } from "../remove.js";
import {
	cleanNote,
	cleanSummary,
	type IncomingNote,
	type IncomingSummary,
} from "./clean.js";
import {
	createImportedNotes,
	type ImportedItem,
	type ImportedNotes,
	type ImportedOutcome,
	pieces,
} from "./imported.js";
import { seal, unseal } from "./seal.js";

// Running notes and the summary of a session. Everything they say is sealed with the project's note key before it reaches the
// database; a row is gone with its session and its project. Nothing here logs a word of one. Imported ones (`imported.ts`)
// are read, searched, exported and deleted here with them; what is told of a session (`ofSession`) holds none of them.

/** The most notes one session keeps. */
export const NOTES_PER_SESSION = 2_000;
/** The most notes one computer adds in 24 hours. */
export const NOTES_PER_DAY = 3_000;
/** How many of a project's sessions and notes a new session is told of. */
const TOLD_SESSIONS = 3;
const TOLD_NOTES = 20;
/** Of the one block: the newest notes it may hold, and as many decisions in the developer's words as a start names. */
const FORM_NOTES = 40;
const FORM_DECIDED = 20;
/** More than are given to the notes of one project between two backups. */
const NUMBERS_SKIPPED = 10_000;
/** The newest notes whose files a session is told of, when it opens one of them. */
const FORM_FILED = 200;
const DAY_MS = 86_400_000;
/** How many decisions are written down in one call. */
const PIECE = 10_000;

/** The session a note is of, as the database has it. */
export interface NoteSession {
	id: string;
	projectId: string;
	deviceId: string;
}

export interface AddedNote extends IncomingNote {
	/** Row numbers of the session, when known. */
	first?: number | null;
	last?: number | null;
}

export interface Added {
	stored: number;
	/** neod had them already, or has a newer summary. */
	known: number;
	/** Dropped: nothing a note may say, deleted by the owner, or over a limit. */
	refused: number;
	/** Of the notes handed in that are held: the maker's id and the short number of each. */
	numbers?: { id: string; number: number }[];
}

export interface NoteRef {
	id: string;
	projectId: string;
	deviceId: string;
	/** Null: an imported one whose conversation neod does not hold. */
	sessionId: string | null;
	/** When it was last written, on neod's clock. */
	writtenAt: number;
}

export interface RunningNotes {
	/**
	 * Cleans and keeps what is new. To be called only for a session that may be noted: the caller has looked at the answer of
	 * the folder and at what was deleted, with nothing awaited since.
	 */
	add(
		session: NoteSession,
		notes: AddedNote[],
		summary: IncomingSummary | undefined,
		by: MemoryNoteBy,
	): Added;
	get(id: string): MemoryNote | null;
	summary(id: string): MemoryRunningSummary | null;
	/**
	 * The number of a note or summary of a project, given now where it has none. A number is never given a second time, also
	 * not after what it named was deleted.
	 */
	numberOf(project: string, item: string): number;
	/** What a number names, in whatever project: the caller says which of them may be seen. */
	numbered(
		number: number,
	): { project: string; type: "note" | "summary"; id: string }[];
	/** The summary and the notes of one session, the oldest note first. */
	ofSession(session: string): {
		summary: MemoryRunningSummary | null;
		notes: MemoryNote[];
	};
	/** The newest summaries and notes of a project, of the computers `may` names: what a session is told at its start. */
	recent(
		project: string,
		may: (device: string) => boolean,
	): { summaries: MemoryRunningSummary[]; notes: MemoryNote[] };
	/**
	 * What the one block of a session's start is built of, of the computers `may` names: the last session's summary, the
	 * newest notes, and the newest decisions that carry the developer's words.
	 */
	forForm(
		project: string,
		may: (device: string) => boolean,
	): {
		summary: MemoryRunningSummary | null;
		notes: MemoryNote[];
		/** `noteId`: the id its computer gave it. */
		decisions: (MemoryNote & { noteId: string })[];
		filed: MemoryNote[];
	};
	/** Of these ids of a computer's own notes and summaries, those the owner deleted. */
	deleted(device: string, ids: string[]): string[];
	/** What there is, without a word of it. */
	refs(): { notes: NoteRef[]; summaries: NoteRef[] };
	/** Every note and summary, for the export. */
	all(): { notes: MemoryNote[]; summaries: MemoryRunningSummary[] };
	/**
	 * The owner deletes these notes or summaries for good: written down first, so that neither a restore nor the computer
	 * brings them back. Returns their projects. Throws `NeoError` UNAVAILABLE when it cannot be written down.
	 */
	delete(ids: string[]): string[];
	/** Takes the notes of sessions and projects that are being deleted, and keys with nothing left. */
	remove(going: Removing): void;
	/** Deletes rows that are noted as deleted, or that a restored database holds again; returns their projects. */
	drop(ids: string[]): string[];
	/** Keeps what an import brought (`imported.ts`); of the owner's answers the caller has made sure. */
	addImported(items: ImportedItem[]): Record<ImportedOutcome, number>;
	/** What was imported: of one conversation, by project, and what a deletion takes. */
	imported: Pick<
		ImportedNotes,
		"ofSession" | "going" | "marks" | "counts" | "ids" | "note" | "summary"
	>;
	/** Something was added or went. */
	onChange(listener: () => void): void;
}

/**
 * After a restore the counters are those of the backup, while sessions that are open or taken up again may hold numbers
 * given since: every project goes on far above.
 */
export function skipNoteNumbers(db: Db): void {
	db.run(sql`
		insert into ${memoryNoteCounter} (project_id, last)
		select ${memoryProject.id}, ${NUMBERS_SKIPPED} from ${memoryProject} where true
		on conflict (project_id) do update set last = last + excluded.last
	`);
}

export function createRunningNotes(deps: {
	db: Db;
	keys: ProjectKeys;
	clock: () => number;
	/** Writes a decision down; false when it could not. */
	record(...decisions: Decision[]): boolean;
	/** Whether the owner deleted this: a note by its maker's id, a summary also by its session and time. */
	deleted: Pick<DecisionLog, "goneNote" | "goneSummary">;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}): RunningNotes {
	const { db, keys, clock, log } = deps;
	const listeners: (() => void)[] = [];
	const changed = () => {
		for (const listener of listeners) listener();
	};
	const imported = createImportedNotes({
		db,
		keys,
		clock,
		deleted: deps.deleted,
		log,
	});

	function open<T>(row: {
		id: string;
		projectId: string;
		sealed: Buffer;
	}): T | null {
		const key = keys.get(row.projectId);
		if (!key) return null;
		try {
			return unseal(key, row.id, row.sealed) as T;
		} catch {
			log?.("memory: a note cannot be read", { id: row.id });
			return null;
		}
	}

	type Note = typeof memoryRunningNote.$inferSelect;
	type Summary = typeof memoryRunningSummary.$inferSelect;

	/** `newer`: the note that took its place; a note that stands has none. */
	function noteOf(row: Note, newer: string | null = null): MemoryNote | null {
		const content =
			open<Pick<MemoryNote, "title" | "text" | "files" | "quote">>(row);
		if (!content) return null;
		return {
			id: row.id,
			project: row.projectId,
			session: row.sessionId,
			device: row.deviceId,
			by: row.madeBy,
			kind: MemoryNoteKind.catch("found").parse(row.kind),
			...(row.agent === null ? {} : { agent: row.agent }),
			...content,
			first: row.firstNumber,
			last: row.lastNumber,
			at: row.at,
			...(newer ? { replacedBy: newer } : {}),
		};
	}
	/** Stored notes, each with the note that took its place, in one read. */
	const notesOf = (where: SQL | undefined, ...order: SQL[]): MemoryNote[] =>
		db
			.select({
				row: memoryRunningNote,
				newer: sql<string | null>`min(${memoryNoteReplaced.byId})`,
			})
			.from(memoryRunningNote)
			.leftJoin(
				memoryNoteReplaced,
				eq(memoryNoteReplaced.noteId, memoryRunningNote.id),
			)
			.where(where)
			.groupBy(memoryRunningNote.id)
			// equal times stay in the order they were stored in
			.orderBy(...order, sql`${memoryRunningNote}.rowid`)
			.all()
			.flatMap(({ row, newer }) => noteOf(row, newer) ?? []);
	function summaryOf(row: Summary): MemoryRunningSummary | null {
		const content =
			open<Pick<MemoryRunningSummary, "asked" | "done" | "learned" | "next">>(
				row,
			);
		if (!content) return null;
		return {
			id: row.id,
			project: row.projectId,
			session: row.sessionId,
			device: row.deviceId,
			by: row.madeBy,
			...content,
			at: row.at,
		};
	}

	/** A project with no note and no summary left needs no key. */
	function dropKeys(projects: Iterable<string>) {
		for (const project of new Set(projects)) {
			const has = (
				table:
					| typeof memoryRunningNote
					| typeof memoryRunningSummary
					| typeof memoryImported,
			) =>
				db
					.select({ id: table.id })
					.from(table)
					.where(eq(table.projectId, project))
					.limit(1)
					.get() !== undefined;
			if (
				!has(memoryRunningNote) &&
				!has(memoryRunningSummary) &&
				!has(memoryImported)
			)
				keys.remove(project);
		}
	}

	/**
	 * The earlier notes `ids` names, of the same computer in the same project, do not hold any more because of note `by`.
	 * What is named and not held is passed over, and so is one with the developer's words where `by` has none: what they
	 * said themselves is taken back only by their words.
	 */
	function replace(
		session: NoteSession,
		by: { id: string; at: number; quoted: boolean },
		ids: string[],
	) {
		const earlier = db
			.select()
			.from(memoryRunningNote)
			.where(
				and(
					eq(memoryRunningNote.deviceId, session.deviceId),
					inArray(
						memoryRunningNote.noteId,
						ids.slice(0, MEMORY_NOTE_REPLACES_MAX),
					),
					eq(memoryRunningNote.projectId, session.projectId),
					lte(memoryRunningNote.at, by.at),
					ne(memoryRunningNote.id, by.id),
				),
			)
			.all();
		for (const row of earlier) {
			if (!by.quoted && open<{ quote?: string }>(row)?.quote !== undefined)
				continue;
			db.insert(memoryNoteReplaced)
				.values({ noteId: row.id, byId: by.id })
				.onConflictDoNothing()
				.run();
		}
	}

	const countOf = (where: SQL | undefined) =>
		db.select({ n: count() }).from(memoryRunningNote).where(where).get()?.n ??
		0;

	// asked for every note a session is told of: the query is built once
	const heldNumber = db
		.select({ number: memoryNoteNumber.number })
		.from(memoryNoteNumber)
		.where(
			and(
				eq(memoryNoteNumber.itemId, sql.placeholder("item")),
				eq(memoryNoteNumber.projectId, sql.placeholder("project")),
			),
		)
		.prepare();

	function numberOf(project: string, item: string): number {
		const held = heldNumber.get({ project, item });
		if (held) return held.number;
		return db.transaction(() => {
			const { last } = db
				.insert(memoryNoteCounter)
				.values({ projectId: project, last: 1 })
				.onConflictDoUpdate({
					target: memoryNoteCounter.projectId,
					set: { last: sql`${memoryNoteCounter.last} + 1` },
				})
				.returning()
				.get();
			db.insert(memoryNoteNumber)
				.values({ projectId: project, itemId: item, number: last })
				.run();
			return last;
		});
	}

	function addNotes(
		session: NoteSession,
		notes: AddedNote[],
		by: MemoryNoteBy,
		key: () => Buffer,
	): Added {
		const numbers: { id: string; number: number }[] = [];
		const result = { stored: 0, known: 0, refused: 0 };
		const now = clock();
		let inSession = countOf(eq(memoryRunningNote.sessionId, session.id));
		let today = countOf(
			and(
				eq(memoryRunningNote.deviceId, session.deviceId),
				eq(memoryRunningNote.madeBy, "computer"),
				gte(memoryRunningNote.createdAt, now - DAY_MS),
			),
		);
		for (const note of notes) {
			const have = db
				.select({
					id: memoryRunningNote.id,
					project: memoryRunningNote.projectId,
				})
				.from(memoryRunningNote)
				.where(
					and(
						eq(memoryRunningNote.deviceId, session.deviceId),
						eq(memoryRunningNote.noteId, note.id),
					),
				)
				.get();
			if (have) {
				result.known++;
				numbers.push({ id: note.id, number: numberOf(have.project, have.id) });
				continue;
			}
			// one note for each run of a subagent
			const again =
				note.agent !== undefined &&
				countOf(
					and(
						eq(memoryRunningNote.sessionId, session.id),
						eq(memoryRunningNote.agent, note.agent),
					),
				) > 0;
			const content =
				again || deps.deleted.goneNote(session.deviceId, note.id)
					? null
					: cleanNote(note);
			const full =
				inSession >= NOTES_PER_SESSION ||
				(by === "computer" && today >= NOTES_PER_DAY);
			if (!content || full) {
				result.refused++;
				continue;
			}
			const id = randomUUID();
			const at = Math.min(note.at, now);
			db.insert(memoryRunningNote)
				.values({
					id,
					projectId: session.projectId,
					sessionId: session.id,
					deviceId: session.deviceId,
					madeBy: by,
					noteId: note.id,
					agent: note.agent ?? null,
					kind: note.kind,
					sealed: seal(key(), id, content),
					firstNumber: note.first ?? null,
					lastNumber: note.last ?? null,
					at,
					createdAt: now,
					quoted: content.quote !== undefined,
				})
				.run();
			// a helper agent is told of no note, so its note takes the place of none; nor does one
			// whose title is not told, so that nothing told is hidden behind what is not
			if (
				note.agent === undefined &&
				note.replaces?.length &&
				notedLine("", note.kind, content.title) !== null
			)
				replace(
					session,
					{ id, at, quoted: content.quote !== undefined },
					note.replaces,
				);
			numbers.push({ id: note.id, number: numberOf(session.projectId, id) });
			inSession++;
			today++;
			result.stored++;
		}
		return { ...result, ...(numbers.length > 0 && { numbers }) };
	}

	function addSummary(
		session: NoteSession,
		summary: IncomingSummary,
		by: MemoryNoteBy,
		key: () => Buffer,
	): Added {
		const one = (of: keyof Added) => ({
			stored: 0,
			known: 0,
			refused: 0,
			[of]: 1,
		});
		const now = clock();
		const at = Math.min(summary.at, now);
		const have = db
			.select()
			.from(memoryRunningSummary)
			.where(eq(memoryRunningSummary.sessionId, session.id))
			.get();
		// an older one that waited on the computer does not take the place of a newer one
		if (have && (have.noteId === summary.id ? at <= have.at : at < have.at))
			return one("known");
		if (
			deps.deleted.goneNote(session.deviceId, summary.id) ||
			(!have && deps.deleted.goneSummary(session.id, at))
		)
			return one("refused");
		const content = cleanSummary(summary);
		if (!content) return one("refused");
		const id = have?.id ?? randomUUID();
		const values = {
			madeBy: by,
			noteId: summary.id,
			sealed: seal(key(), id, content),
			at,
			// rises by a second at least: the search index knows a text by it
			updatedAt: have ? Math.max(now, have.updatedAt + 1000) : now,
		};
		if (have)
			db.update(memoryRunningSummary)
				.set(values)
				.where(eq(memoryRunningSummary.id, id))
				.run();
		else
			db.insert(memoryRunningSummary)
				.values({
					id,
					projectId: session.projectId,
					sessionId: session.id,
					deviceId: session.deviceId,
					...values,
				})
				.run();
		return one("stored");
	}

	/** The newest rows of a project, of the computers `may` names. */
	function newest<T extends Note | Summary>(
		project: string,
		may: (device: string) => boolean,
		table: typeof memoryRunningNote | typeof memoryRunningSummary,
		most: number,
		only?: SQL,
	): T[] {
		const devices = db
			.selectDistinct({ id: table.deviceId })
			.from(table)
			.where(eq(table.projectId, project))
			.all()
			.map((row) => row.id)
			.filter(may);
		if (devices.length === 0) return [];
		return db
			.select()
			.from(table)
			.where(
				and(
					eq(table.projectId, project),
					inArray(table.deviceId, devices),
					only,
				),
			)
			.orderBy(desc(table.at))
			.limit(most)
			.all() as T[];
	}

	/** The newest notes of a project that none took the place of. */
	const standingRows = (
		project: string,
		may: (device: string) => boolean,
		most: number,
		only?: SQL,
	) =>
		newest<Note>(
			project,
			may,
			memoryRunningNote,
			most,
			and(
				notInArray(
					memoryRunningNote.id,
					db.select({ id: memoryNoteReplaced.noteId }).from(memoryNoteReplaced),
				),
				only,
			),
		);
	const standing = (
		project: string,
		may: (device: string) => boolean,
		most: number,
	) => standingRows(project, may, most).flatMap((row) => noteOf(row) ?? []);

	const noteRows = (ids: string[]) =>
		pieces(ids).flatMap((piece) =>
			db
				.select()
				.from(memoryRunningNote)
				.where(inArray(memoryRunningNote.id, piece))
				.all(),
		);
	const summaryRows = (ids: string[]) =>
		pieces(ids).flatMap((piece) =>
			db
				.select()
				.from(memoryRunningSummary)
				.where(inArray(memoryRunningSummary.id, piece))
				.all(),
		);

	function drop(ids: string[]): string[] {
		if (ids.length === 0) return [];
		let projects = [...noteRows(ids), ...summaryRows(ids)].map(
			(row) => row.projectId,
		);
		for (const piece of pieces(ids)) {
			db.delete(memoryRunningNote)
				.where(inArray(memoryRunningNote.id, piece))
				.run();
			db.delete(memoryRunningSummary)
				.where(inArray(memoryRunningSummary.id, piece))
				.run();
		}
		// not `push(...)`: an import is more than one call can take as arguments
		projects = projects.concat(imported.drop(ids));
		dropKeys(projects);
		changed();
		return [...new Set(projects)];
	}

	return {
		add(session, notes, summary, by) {
			let made: Buffer | undefined;
			// only when something is kept: a project with nothing needs no key
			const key = () => {
				made ??= keys.ensure(session.projectId);
				return made;
			};
			const result = db.transaction(() => {
				const added = addNotes(session, notes, by, key);
				const also = summary && addSummary(session, summary, by, key);
				return {
					stored: added.stored + (also?.stored ?? 0),
					known: added.known + (also?.known ?? 0),
					refused: added.refused + (also?.refused ?? 0),
					...(added.numbers && { numbers: added.numbers }),
				};
			});
			if (result.stored > 0) changed();
			return result;
		},
		numberOf,
		numbered(number) {
			return db
				.select({
					project: memoryNoteNumber.projectId,
					id: memoryNoteNumber.itemId,
				})
				.from(memoryNoteNumber)
				.where(eq(memoryNoteNumber.number, number))
				.orderBy(asc(memoryNoteNumber.projectId))
				.all()
				.map(({ project, id }) => ({
					project,
					type:
						noteRows([id]).length > 0
							? ("note" as const)
							: ("summary" as const),
					id,
				}));
		},
		get: (id) => notesOf(eq(memoryRunningNote.id, id))[0] ?? imported.note(id),
		summary(id) {
			const [row] = summaryRows([id]);
			return row ? summaryOf(row) : imported.summary(id);
		},
		addImported(items) {
			const result = imported.add(items);
			if (result.stored > 0) changed();
			return result;
		},
		imported,
		ofSession(session) {
			const summary = db
				.select()
				.from(memoryRunningSummary)
				.where(eq(memoryRunningSummary.sessionId, session))
				.get();
			return {
				summary: summary ? summaryOf(summary) : null,
				notes: notesOf(
					eq(memoryRunningNote.sessionId, session),
					asc(memoryRunningNote.at),
					asc(memoryRunningNote.createdAt),
				),
			};
		},
		recent(project, may) {
			return {
				summaries: newest<Summary>(
					project,
					may,
					memoryRunningSummary,
					TOLD_SESSIONS,
				).flatMap((row) => summaryOf(row) ?? []),
				notes: standing(project, may, TOLD_NOTES),
			};
		},
		forForm(project, may) {
			const [summary] = newest<Summary>(
				project,
				may,
				memoryRunningSummary,
				1,
			).flatMap((row) => summaryOf(row) ?? []);
			// each row is opened once: the newest are the steps and name the files; the decisions are asked for by their
			// column, however many notes came after them
			const opened = new Map<string, MemoryNote | null>();
			const once = (row: Note) => {
				const have = opened.get(row.id);
				if (have !== undefined) return have;
				const note = noteOf(row);
				opened.set(row.id, note);
				return note;
			};
			const newestNotes = standingRows(project, may, FORM_FILED).flatMap(
				(row) => once(row) ?? [],
			);
			return {
				summary: summary ?? null,
				notes: newestNotes.slice(0, FORM_NOTES),
				filed: newestNotes,
				decisions: standingRows(
					project,
					may,
					FORM_DECIDED,
					and(
						eq(memoryRunningNote.kind, "decision"),
						eq(memoryRunningNote.quoted, true),
					),
				).flatMap((row) => {
					const note = once(row);
					return note ? [{ ...note, noteId: row.noteId }] : [];
				}),
			};
		},
		deleted: (device, ids) =>
			ids.filter((id) => deps.deleted.goneNote(device, id)),
		refs() {
			const more = imported.refs();
			const notes: NoteRef[] = db
				.select({
					id: memoryRunningNote.id,
					projectId: memoryRunningNote.projectId,
					deviceId: memoryRunningNote.deviceId,
					sessionId: memoryRunningNote.sessionId,
					writtenAt: memoryRunningNote.createdAt,
				})
				.from(memoryRunningNote)
				.all();
			const summaries: NoteRef[] = db
				.select({
					id: memoryRunningSummary.id,
					projectId: memoryRunningSummary.projectId,
					deviceId: memoryRunningSummary.deviceId,
					sessionId: memoryRunningSummary.sessionId,
					writtenAt: memoryRunningSummary.updatedAt,
				})
				.from(memoryRunningSummary)
				.all();
			return {
				notes: notes.concat(more.notes),
				summaries: summaries.concat(more.summaries),
			};
		},
		all() {
			const more = imported.all();
			return {
				notes: notesOf(undefined, desc(memoryRunningNote.at)).concat(
					more.notes,
				),
				summaries: db
					.select()
					.from(memoryRunningSummary)
					.orderBy(desc(memoryRunningSummary.at))
					.all()
					.flatMap((row) => summaryOf(row) ?? [])
					.concat(more.summaries),
			};
		},
		delete(ids) {
			const notes = noteRows(ids);
			const summaries = summaryRows(ids);
			const others = imported.marks(ids);
			const at = clock();
			const decisions: Decision[] = [
				...others,
				...notes.map((row) => ({
					kind: "note" as const,
					id: row.id,
					device: row.deviceId,
					external: row.noteId,
					at,
				})),
				...summaries.map((row) => ({
					kind: "note" as const,
					id: row.id,
					device: row.deviceId,
					external: row.noteId,
					summaryOf: row.sessionId,
					at,
				})),
			];
			if (decisions.length === 0) return [];
			// in pieces: an import is more than one call can take as arguments
			const noted = () => {
				for (let from = 0; from < decisions.length; from += PIECE)
					if (!deps.record(...decisions.slice(from, from + PIECE)))
						return false;
				return true;
			};
			if (!noted())
				throw new NeoError(
					"UNAVAILABLE",
					"This cannot be noted down, so nothing was deleted",
				);
			const gone = drop([
				...[...notes, ...summaries].map((row) => row.id),
				...others.map((mark) => ("id" in mark ? mark.id : "")),
			]);
			// the write-ahead log holds old pages: written into the database, zeroed there, and the log emptied
			db.$client.pragma("wal_checkpoint(TRUNCATE)");
			return gone;
		},
		remove({ projects, sessions }) {
			// while the rows of the conversations still say which computer and which session they were
			imported.remove(projects, sessions);
			const ids = sessions.map((s) => s.id);
			for (const table of [memoryRunningNote, memoryRunningSummary]) {
				if (ids.length)
					db.delete(table).where(inArray(table.sessionId, ids)).run();
				if (projects.length)
					db.delete(table).where(inArray(table.projectId, projects)).run();
			}
			dropKeys([...projects, ...sessions.map((s) => s.projectId)]);
		},
		drop,
		onChange: (listener) => void listeners.push(listener),
	};
}

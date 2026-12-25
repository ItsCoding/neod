import { randomUUID } from "node:crypto";
import {
	type MemoryDelete,
	type MemoryNote,
	MemoryNoteKind,
	type MemoryRunningSummary,
} from "@neo/shared";
import { and, asc, count, desc, eq, gt, inArray, ne } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryImported, memorySession } from "../../db/schema.js";
import type { Decision, DecisionLog } from "../decisions.js";
import type { ProjectKeys } from "../keys.js";
import type { RawSession } from "../raw-store.js";
import {
	type CleanSummary,
	cleanNote,
	cleanSummary,
	type IncomingNote,
} from "./clean.js";
import { seal, unseal } from "./seal.js";
import type { NoteRef } from "./store.js";

// Notes and summaries imported from claude-mem. They are notes like the running ones (`MemoryNote`, marked `imported`), but
// most have no conversation in neod: the conversation is found, when there is one, by the computer and Claude Code's id of
// the session. Each is taken once, by its key, whoever sends it, and one the owner deleted is refused for good: every way
// out writes its key into the list of decisions. They are not part of what a session or a model that draws facts is told
// of a session.

/** The most one computer can bring. */
export const IMPORTED_PER_DEVICE = 100_000;
/** Under which "computer" the list of decisions keeps the keys of deleted ones: a key is deleted for every computer. */
const BY = "claude-mem";
const PIECE = 10_000;

export interface ImportedItem {
	/** `importKey` or `summaryImportKey`. */
	key: string;
	project: string;
	device: string;
	/** Claude Code's id of the session; "" when not known. */
	external: string;
	at: number;
	content:
		| { note: Pick<IncomingNote, "kind" | "title" | "text" | "files"> }
		| { summary: CleanSummary };
}

/** `refused`: nothing a note may say, or over the limit of one computer. */
export type ImportedOutcome = "stored" | "known" | "deleted" | "refused";

/** What the owner, or the keep time (`before`), deletes. */
export type ImportedDeletion =
	MemoryDelete | { forget: string } | { before: number };

/** A conversation that goes, as far as an imported note is found by it. */
type Going = { deviceId: string; externalId: string };

type Row = typeof memoryImported.$inferSelect;

/** `ids` in pieces one statement can hold: an import is many thousands. */
export const pieces = (ids: string[]) =>
	Array.from({ length: Math.ceil(ids.length / PIECE) }, (_, i) =>
		ids.slice(i * PIECE, (i + 1) * PIECE),
	);

export function createImportedNotes(deps: {
	db: Db;
	keys: ProjectKeys;
	clock: () => number;
	deleted: Pick<DecisionLog, "goneNote">;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}) {
	const { db, keys, clock, log } = deps;

	function open<T>(row: Row): T | null {
		const key = keys.get(row.projectId);
		if (!key) return null;
		try {
			return unseal(key, row.id, row.sealed) as T;
		} catch {
			log?.("memory: a note cannot be read", { id: row.id });
			return null;
		}
	}

	/** The stored conversation it is of; null where neod holds none. */
	const conversation = (
		row: Pick<Row, "projectId" | "deviceId" | "externalSession">,
	) =>
		row.externalSession === ""
			? null
			: (db
					.select({ id: memorySession.id })
					.from(memorySession)
					.where(
						and(
							eq(memorySession.projectId, row.projectId),
							eq(memorySession.deviceId, row.deviceId),
							eq(memorySession.externalId, row.externalSession),
							gt(memorySession.rows, 0),
						),
					)
					.get()?.id ?? null);

	const from = (row: Row) => ({
		id: row.id,
		project: row.projectId,
		session: conversation(row),
		device: row.deviceId,
		by: "computer" as const,
		imported: "claude-mem" as const,
		at: row.at,
	});
	function noteOf(row: Row): MemoryNote | null {
		const content = open<Pick<MemoryNote, "title" | "text" | "files">>(row);
		return (
			content && {
				...from(row),
				kind: MemoryNoteKind.catch("found").parse(row.kind),
				...content,
				first: null,
				last: null,
			}
		);
	}
	function summaryOf(row: Row): MemoryRunningSummary | null {
		const content = open<CleanSummary>(row);
		return content && { ...from(row), ...content };
	}

	const rows = (ids: string[], type?: Row["type"]) =>
		pieces(ids).flatMap((piece) =>
			db
				.select()
				.from(memoryImported)
				.where(
					and(
						inArray(memoryImported.id, piece),
						type && eq(memoryImported.type, type),
					),
				)
				.all(),
		);

	/** Joins a row to the conversation it is of, when neod holds it (`conversation`, for many rows at once). */
	const ofConversation = and(
		eq(memorySession.projectId, memoryImported.projectId),
		eq(memorySession.externalId, memoryImported.externalSession),
		eq(memorySession.deviceId, memoryImported.deviceId),
		ne(memoryImported.externalSession, ""),
		gt(memorySession.rows, 0),
	);
	const refs = (type: Row["type"]): NoteRef[] =>
		db
			.select({
				id: memoryImported.id,
				projectId: memoryImported.projectId,
				deviceId: memoryImported.deviceId,
				sessionId: memorySession.id,
				writtenAt: memoryImported.createdAt,
			})
			.from(memoryImported)
			.leftJoin(memorySession, ofConversation)
			.where(eq(memoryImported.type, type))
			.all();

	const all = <T>(type: Row["type"], of: (row: Row) => T | null): T[] =>
		db
			.select()
			.from(memoryImported)
			.where(eq(memoryImported.type, type))
			.orderBy(desc(memoryImported.at))
			.all()
			.flatMap((row) => of(row) ?? []);

	return {
		/** Keeps what is new. The caller has looked at the answer and at the conversation; nothing awaited since. */
		add(items: ImportedItem[]): Record<ImportedOutcome, number> {
			const result = { stored: 0, known: 0, deleted: 0, refused: 0 };
			const sealing = new Map<string, Buffer>();
			db.transaction(() => {
				const held = new Map<string, number>();
				const holds = (device: string) =>
					held.get(device) ??
					db
						.select({ n: count() })
						.from(memoryImported)
						.where(eq(memoryImported.deviceId, device))
						.get()?.n ??
					0;
				for (const item of items) {
					if (deps.deleted.goneNote(BY, item.key)) {
						result.deleted++;
						continue;
					}
					if (
						db
							.select({ id: memoryImported.id })
							.from(memoryImported)
							.where(eq(memoryImported.importKey, item.key))
							.get()
					) {
						result.known++;
						continue;
					}
					const note = "note" in item.content ? item.content.note : undefined;
					const content =
						"note" in item.content
							? cleanNote(item.content.note)
							: cleanSummary(item.content.summary);
					const have = holds(item.device);
					if (!content || have >= IMPORTED_PER_DEVICE) {
						result.refused++;
						continue;
					}
					let key = sealing.get(item.project);
					if (!key) {
						key = keys.ensure(item.project);
						sealing.set(item.project, key);
					}
					const id = randomUUID();
					const now = clock();
					db.insert(memoryImported)
						.values({
							id,
							projectId: item.project,
							deviceId: item.device,
							externalSession: item.external,
							importKey: item.key,
							type: note ? "note" : "summary",
							kind: note?.kind ?? null,
							sealed: seal(key, id, content),
							at: Math.min(item.at, now),
							createdAt: now,
						})
						.run();
					held.set(item.device, have + 1);
					result.stored++;
				}
			});
			return result;
		},
		note(id: string): MemoryNote | null {
			const [row] = rows([id], "note");
			return row ? noteOf(row) : null;
		},
		summary(id: string): MemoryRunningSummary | null {
			const [row] = rows([id], "summary");
			return row ? summaryOf(row) : null;
		},
		/** What is imported of one stored conversation, the oldest first. */
		ofSession(session: string): {
			notes: MemoryNote[];
			summaries: MemoryRunningSummary[];
		} {
			const of = db
				.select()
				.from(memorySession)
				.where(eq(memorySession.id, session))
				.get();
			const found = of
				? db
						.select()
						.from(memoryImported)
						.where(
							and(
								eq(memoryImported.projectId, of.projectId),
								eq(memoryImported.deviceId, of.deviceId),
								eq(memoryImported.externalSession, of.externalId),
							),
						)
						.orderBy(asc(memoryImported.at), asc(memoryImported.createdAt))
						.all()
				: [];
			return {
				notes: found.flatMap((row) =>
					row.type === "note" ? (noteOf(row) ?? []) : [],
				),
				summaries: found.flatMap((row) =>
					row.type === "summary" ? (summaryOf(row) ?? []) : [],
				),
			};
		},
		refs: () => ({ notes: refs("note"), summaries: refs("summary") }),
		all: () => ({
			notes: all("note", noteOf),
			summaries: all("summary", summaryOf),
		}),
		/** What the list of decisions has to say about these before they go. */
		marks(ids: string[]): Decision[] {
			const at = clock();
			return rows(ids).map((row) => ({
				kind: "note",
				id: row.id,
				device: BY,
				external: row.importKey,
				at,
			}));
		},
		/**
		 * The ids `what` takes. `sessions`: the conversations it takes, with which what is imported of them goes; an age takes
		 * of the rest what is older and has no conversation to stay with.
		 */
		going(what: ImportedDeletion, sessions: Going[], before?: number) {
			const listed = new Set(
				sessions.map((s) => `${s.deviceId} ${s.externalId}`),
			);
			const takes = (row: {
				projectId: string;
				deviceId: string;
				externalSession: string;
				at: number;
				conversation: string | null;
			}): boolean => {
				if ("forget" in what) return row.projectId === what.forget;
				if (!("before" in what)) {
					if (what.by === "everything") return true;
					if (what.by === "device") return row.deviceId === what.device;
					if (what.by === "project")
						return (
							row.projectId === what.project &&
							(!what.devices || what.devices.includes(row.deviceId))
						);
				}
				if (listed.has(`${row.deviceId} ${row.externalSession}`)) return true;
				const cutoff = "before" in what ? what.before : before;
				return (
					cutoff !== undefined && row.at < cutoff && row.conversation === null
				);
			};
			return db
				.select({
					id: memoryImported.id,
					projectId: memoryImported.projectId,
					deviceId: memoryImported.deviceId,
					externalSession: memoryImported.externalSession,
					at: memoryImported.at,
					conversation: memorySession.id,
				})
				.from(memoryImported)
				.leftJoin(memorySession, ofConversation)
				.all()
				.filter(takes)
				.map((row) => row.id);
		},
		/** Takes what is of these projects and of these conversations, while their rows are still there. */
		remove(projects: string[], sessions: RawSession[]) {
			if (projects.length)
				db.delete(memoryImported)
					.where(inArray(memoryImported.projectId, projects))
					.run();
			for (const { id } of sessions) {
				const of = db
					.select()
					.from(memorySession)
					.where(eq(memorySession.id, id))
					.get();
				if (of)
					db.delete(memoryImported)
						.where(
							and(
								eq(memoryImported.projectId, of.projectId),
								eq(memoryImported.deviceId, of.deviceId),
								eq(memoryImported.externalSession, of.externalId),
							),
						)
						.run();
			}
		},
		/** Returns the projects of what went. */
		drop(ids: string[]): string[] {
			const projects = rows(ids).map((row) => row.projectId);
			for (const piece of pieces(ids))
				db.delete(memoryImported)
					.where(inArray(memoryImported.id, piece))
					.run();
			return projects;
		},
		/** How many of each project. */
		counts(): { project: string; notes: number; summaries: number }[] {
			const found = new Map<
				string,
				{ project: string; notes: number; summaries: number }
			>();
			for (const row of db
				.select({
					project: memoryImported.projectId,
					type: memoryImported.type,
					n: count(),
				})
				.from(memoryImported)
				.groupBy(memoryImported.projectId, memoryImported.type)
				.all()) {
				const of = found.get(row.project) ?? {
					project: row.project,
					notes: 0,
					summaries: 0,
				};
				of[row.type === "note" ? "notes" : "summaries"] = row.n;
				found.set(row.project, of);
			}
			return [...found.values()];
		},
		/** The ids of everything imported, or of one project. */
		ids(project?: string): string[] {
			return db
				.select({ id: memoryImported.id })
				.from(memoryImported)
				.where(
					project === undefined
						? undefined
						: eq(memoryImported.projectId, project),
				)
				.all()
				.map((row) => row.id);
		},
	};
}

export type ImportedNotes = ReturnType<typeof createImportedNotes>;

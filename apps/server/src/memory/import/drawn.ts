import {
	type MemoryNote,
	type MemoryRunningSummary,
	removeSecrets,
} from "@neo/shared";
import { and, asc, count, eq, isNull, lte, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import {
	memoryImported,
	memoryImportedDraw,
	memoryImportedFact,
	setting,
} from "../../db/schema.js";
import type { DrawRow } from "../draw/types.js";
import type { Facts } from "../facts/store.js";

// Facts from the notes imported from claude-mem: whether the owner asked for a run, which notes a model has read, and which
// fact came from which note. The drawing itself is the queue's (`draw/queue.ts`); nothing here sends a word. A fact goes
// when its note does, however the note went (`sweep`).

const KEY = "memory.imported-draw";
/** `upto`: the run takes what was imported up to here; null: no run. */
const Run = z.object({
	upto: z.number().nullable(),
	attempts: z.number(),
	nextAt: z.number().nullable(),
	/** The last run gave up. */
	failed: z.boolean(),
});
export type ImportedRun = z.infer<typeof Run>;
const NONE: ImportedRun = {
	upto: null,
	attempts: 0,
	nextAt: null,
	failed: false,
};
const PIECE = 10_000;

/** The imported notes of one computer in one project: what one call may hold, as with a session. */
export interface ImportedGroup {
	projectId: string;
	deviceId: string;
	notes: number;
	summaries: number;
}

export interface ImportedBatch {
	rows: DrawRow[];
	/** Everything the batch is done with: also what cannot be read. */
	ids: string[];
	/** By the number of a row. */
	of: Map<number, { id: string; at: number }>;
}

export function createImportedDraw(deps: {
	db: Db;
	clock: () => number;
	notes: {
		note(id: string): MemoryNote | null;
		summary(id: string): MemoryRunningSummary | null;
	};
	facts: Pick<Facts, "removeFor">;
	/** Also out of the Assistant's chats. */
	scrub(ids: string[]): void;
	/** These facts went: what was written from them goes too. */
	gone?(ids: string[]): void;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}) {
	const { db, clock, facts, log } = deps;

	const run = (): ImportedRun =>
		Run.safeParse(
			db.select().from(setting).where(eq(setting.key, KEY)).get()?.value,
		).data ?? NONE;
	const write = (value: ImportedRun) =>
		db
			.insert(setting)
			.values({ key: KEY, value, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: clock() },
			})
			.run();

	const unread = (upto: number) =>
		and(
			isNull(memoryImportedDraw.importedId),
			lte(memoryImported.createdAt, upto),
		);

	function textOf(id: string, type: "note" | "summary"): string | null {
		if (type === "note") {
			const note = deps.notes.note(id);
			return note && `${note.title}\n${note.text}`;
		}
		const summary = deps.notes.summary(id);
		if (!summary) return null;
		return (["asked", "done", "learned", "next"] as const)
			.filter((part) => summary[part])
			.map((part) => `${part}: ${summary[part]}`)
			.join("\n");
	}

	return {
		run,
		/** The owner asked; what failed before is forgotten. */
		start: (upto: number) => write({ ...NONE, upto }),
		end: (failed = false) => write({ ...NONE, failed }),
		retryAt: (attempts: number, nextAt: number) =>
			write({ ...run(), attempts, nextAt }),

		/** What no model has read yet, of what was imported up to `upto`. The caller says which answers allow it. */
		groups(upto: number): ImportedGroup[] {
			const found = new Map<string, ImportedGroup>();
			for (const row of db
				.select({
					projectId: memoryImported.projectId,
					deviceId: memoryImported.deviceId,
					type: memoryImported.type,
					n: count(),
				})
				.from(memoryImported)
				.leftJoin(
					memoryImportedDraw,
					eq(memoryImportedDraw.importedId, memoryImported.id),
				)
				.where(unread(upto))
				.groupBy(
					memoryImported.projectId,
					memoryImported.deviceId,
					memoryImported.type,
				)
				.orderBy(asc(memoryImported.projectId), asc(memoryImported.deviceId))
				.all()) {
				const key = `${row.projectId} ${row.deviceId}`;
				const group = found.get(key) ?? {
					projectId: row.projectId,
					deviceId: row.deviceId,
					notes: 0,
					summaries: 0,
				};
				group[row.type === "note" ? "notes" : "summaries"] += row.n;
				found.set(key, group);
			}
			return [...found.values()];
		},

		/**
		 * The unread notes of a group, the oldest first, cut into calls of at most `budget` characters of rows. Each batch
		 * takes at least one: a note longer than a call is shortened.
		 */
		*batches(
			group: Pick<ImportedGroup, "projectId" | "deviceId">,
			upto: number,
			budget: number,
		): Generator<ImportedBatch> {
			const list = db
				.select({
					id: memoryImported.id,
					type: memoryImported.type,
					at: memoryImported.at,
				})
				.from(memoryImported)
				.leftJoin(
					memoryImportedDraw,
					eq(memoryImportedDraw.importedId, memoryImported.id),
				)
				.where(
					and(
						unread(upto),
						eq(memoryImported.projectId, group.projectId),
						eq(memoryImported.deviceId, group.deviceId),
					),
				)
				.orderBy(asc(memoryImported.at), asc(memoryImported.createdAt))
				.all();
			let batch: ImportedBatch = { rows: [], ids: [], of: new Map() };
			let used = 0;
			for (const item of list) {
				const read = textOf(item.id, item.type);
				if (read === null) {
					batch.ids.push(item.id);
					continue;
				}
				// a model wrote it, so nothing of it is ever the owner's words
				const row: DrawRow = {
					number: batch.rows.length + 1,
					who: "agent",
					// the server's second pass once more, right before
					text: removeSecrets(read).text,
				};
				let size = JSON.stringify(row).length + 1;
				if (used + size > budget && batch.rows.length > 0) {
					yield batch;
					batch = { rows: [], ids: [], of: new Map() };
					used = 0;
					row.number = 1;
				}
				while (row.text !== "" && size > budget) {
					row.text = row.text.slice(0, row.text.length - (size - budget));
					size = JSON.stringify(row).length + 1;
				}
				batch.rows.push(row);
				batch.ids.push(item.id);
				batch.of.set(row.number, { id: item.id, at: item.at });
				used += size;
			}
			if (batch.ids.length > 0) yield batch;
		},

		/** Whether the note is still there: it may have been deleted while a model read it. */
		has: (id: string) =>
			db
				.select({ id: memoryImported.id })
				.from(memoryImported)
				.where(eq(memoryImported.id, id))
				.get() !== undefined,

		/** A model has read these; the run is not asked to try them again. */
		read(ids: string[]) {
			const drawnAt = clock();
			for (const id of ids)
				if (this.has(id))
					db.insert(memoryImportedDraw)
						.values({ importedId: id, drawnAt })
						.onConflictDoNothing()
						.run();
			const { upto } = run();
			write({ ...NONE, upto });
		},

		link: (factId: string, importedId: string) =>
			void db
				.insert(memoryImportedFact)
				.values({ factId, importedId })
				.onConflictDoNothing()
				.run(),

		/** How many facts neod holds that it drew from imported notes. */
		facts: () =>
			db.select({ n: count() }).from(memoryImportedFact).get()?.n ?? 0,

		/** Deletes the facts whose note is gone. Never throws: it is tried again in the next round. */
		sweep() {
			const gone = db
				.select({ id: memoryImportedFact.factId })
				.from(memoryImportedFact)
				.where(
					notInArray(
						memoryImportedFact.importedId,
						db.select({ id: memoryImported.id }).from(memoryImported),
					),
				)
				.all()
				.map((row) => row.id);
			try {
				for (let from = 0; from < gone.length; from += PIECE) {
					const piece = gone.slice(from, from + PIECE);
					deps.scrub(piece);
					facts.removeFor({ facts: piece });
				}
				if (gone.length > 0) deps.gone?.(gone);
			} catch (error) {
				log?.("memory: facts of deleted notes are not gone yet", {
					code: (error as Error).name,
				});
			}
		},
	};
}
export type ImportedDraw = ReturnType<typeof createImportedDraw>;

import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { mediaItem } from "../db/schema.js";
import type { MediaProbe } from "./probe.js";
import type { Verdict } from "./tv-profile.js";

// The scan results of the TV-versions feature (`media_item`, migration 0052).

export type MediaStatus =
	"needs" | "queued" | "converting" | "done" | "failed" | "plays" | "refused";

export interface MediaRow {
	id: string;
	stack: string;
	/** The host folder of the bind the file lies in. */
	bindHost: string;
	/** The path of the file below the bind. */
	relPath: string;
	size: number;
	mtimeMs: number;
	probe: MediaProbe;
	verdict: Verdict;
	status: MediaStatus;
	statusDetail: string | null;
	/** 0-1 while converting. */
	progress: number | null;
	queuedAt: number | null;
	/** The job that was writing a `.part` for this row (a later attempt may remove only such a file). */
	partJob: string | null;
	updatedAt: number;
}

export interface ScannedFile {
	stack: string;
	bindHost: string;
	relPath: string;
	size: number;
	mtimeMs: number;
	probe: MediaProbe;
	verdict: Verdict;
	status: MediaStatus;
}

export type MediaPatch = Partial<
	Pick<
		MediaRow,
		| "size"
		| "mtimeMs"
		| "probe"
		| "verdict"
		| "status"
		| "statusDetail"
		| "progress"
		| "queuedAt"
		| "partJob"
		| "relPath"
	>
>;

export const MEDIA_ACTIVE: readonly MediaStatus[] = ["queued", "converting"];

export const pathKey = (bindHost: string, relPath: string): string =>
	`${bindHost}\0${relPath}`;

type Raw = typeof mediaItem.$inferSelect;

function toRow(r: Raw): MediaRow {
	return {
		id: r.id,
		stack: r.stack,
		bindHost: r.bindHost,
		relPath: r.relPath,
		size: r.size,
		mtimeMs: r.mtimeMs,
		probe: JSON.parse(r.probeJson) as MediaProbe,
		verdict: JSON.parse(r.verdictJson) as Verdict,
		status: r.status as MediaStatus,
		statusDetail: r.statusDetail,
		progress: r.progress,
		queuedAt: r.queuedAt,
		partJob: r.partJob,
		updatedAt: r.updatedAt,
	};
}

export class MediaStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	list(stack: string): MediaRow[] {
		return this.db
			.select()
			.from(mediaItem)
			.where(eq(mediaItem.stack, stack))
			.orderBy(asc(mediaItem.relPath))
			.all()
			.map(toRow);
	}

	get(id: string): MediaRow | null {
		const r = this.db
			.select()
			.from(mediaItem)
			.where(eq(mediaItem.id, id))
			.get();
		return r ? toRow(r) : null;
	}

	/** The rows of one stack among `ids`, in the order of `ids`; ids of another stack or unknown ids are left out. */
	getMany(stack: string, ids: string[]): MediaRow[] {
		if (ids.length === 0) return [];
		const rows = new Map(
			this.db
				.select()
				.from(mediaItem)
				.where(and(eq(mediaItem.stack, stack), inArray(mediaItem.id, ids)))
				.all()
				.map((r) => [r.id, toRow(r)] as const),
		);
		return ids.flatMap((id) => rows.get(id) ?? []);
	}

	find(stack: string, bindHost: string, relPath: string): MediaRow | null {
		const r = this.db
			.select()
			.from(mediaItem)
			.where(
				and(
					eq(mediaItem.stack, stack),
					eq(mediaItem.bindHost, bindHost),
					eq(mediaItem.relPath, relPath),
				),
			)
			.get();
		return r ? toRow(r) : null;
	}

	/**
	 * Inserts a probed file or refreshes its row. A row that is queued or converting keeps its status, progress and queue
	 * position: a scan never takes a file out of the queue.
	 */
	upsert(f: ScannedFile): MediaRow {
		const now = this.clock();
		const existing = this.find(f.stack, f.bindHost, f.relPath);
		const fields = {
			size: f.size,
			mtimeMs: f.mtimeMs,
			probeJson: JSON.stringify(f.probe),
			verdictJson: JSON.stringify(f.verdict),
			updatedAt: now,
		};
		if (existing) {
			const active = MEDIA_ACTIVE.includes(existing.status);
			this.db
				.update(mediaItem)
				.set(
					active
						? fields
						: {
								...fields,
								status: f.status,
								statusDetail: null,
								progress: null,
								queuedAt: null,
							},
				)
				.where(eq(mediaItem.id, existing.id))
				.run();
			return this.get(existing.id) as MediaRow;
		}
		const id = `m${randomBytes(9).toString("hex")}`;
		this.db
			.insert(mediaItem)
			.values({
				id,
				stack: f.stack,
				bindHost: f.bindHost,
				relPath: f.relPath,
				status: f.status,
				...fields,
			})
			.run();
		return this.get(id) as MediaRow;
	}

	update(id: string, patch: MediaPatch): void {
		const set: Partial<typeof mediaItem.$inferInsert> = {
			updatedAt: this.clock(),
		};
		if (patch.size !== undefined) set.size = patch.size;
		if (patch.mtimeMs !== undefined) set.mtimeMs = patch.mtimeMs;
		if (patch.probe !== undefined) set.probeJson = JSON.stringify(patch.probe);
		if (patch.verdict !== undefined)
			set.verdictJson = JSON.stringify(patch.verdict);
		if (patch.status !== undefined) set.status = patch.status;
		if (patch.statusDetail !== undefined) set.statusDetail = patch.statusDetail;
		if (patch.progress !== undefined) set.progress = patch.progress;
		if (patch.queuedAt !== undefined) set.queuedAt = patch.queuedAt;
		if (patch.partJob !== undefined) set.partJob = patch.partJob;
		if (patch.relPath !== undefined) set.relPath = patch.relPath;
		this.db.update(mediaItem).set(set).where(eq(mediaItem.id, id)).run();
	}

	/** Marks rows queued, in the order given (each one millisecond after the last, so the queue keeps it). */
	queue(ids: string[]): void {
		const base = this.clock();
		ids.forEach((id, i) => {
			this.db
				.update(mediaItem)
				.set({
					status: "queued",
					statusDetail: null,
					progress: null,
					queuedAt: base + i,
					updatedAt: base,
				})
				.where(eq(mediaItem.id, id))
				.run();
		});
	}

	/** The oldest queued row of a stack. */
	nextQueued(stack: string): MediaRow | null {
		const r = this.db
			.select()
			.from(mediaItem)
			.where(and(eq(mediaItem.stack, stack), eq(mediaItem.status, "queued")))
			.orderBy(asc(mediaItem.queuedAt), asc(mediaItem.id))
			.limit(1)
			.get();
		return r ? toRow(r) : null;
	}

	/** Queued and converting rows go back to "needs" (a stack's, or all of them). Returns how many. */
	resetActive(stack?: string, detail?: string): number {
		const active = or(
			eq(mediaItem.status, "queued"),
			eq(mediaItem.status, "converting"),
		);
		const where = stack ? and(eq(mediaItem.stack, stack), active) : active;
		return this.db
			.update(mediaItem)
			.set({
				status: "needs",
				progress: null,
				queuedAt: null,
				// the reason the row is not converting, shown next to "needs"
				...(detail !== undefined ? { statusDetail: detail.slice(0, 500) } : {}),
				updatedAt: this.clock(),
			})
			.where(where)
			.run().changes;
	}

	/** Rows that have a `.part` file written by a conversion (`part_job` set), of every stack. */
	withPart(): MediaRow[] {
		return this.db
			.select()
			.from(mediaItem)
			.where(isNotNull(mediaItem.partJob))
			.all()
			.map(toRow);
	}

	/** Queued rows of a stack go back to "needs" (Stop clears the rest of the queue). */
	resetQueued(stack: string): number {
		return this.db
			.update(mediaItem)
			.set({
				status: "needs",
				progress: null,
				queuedAt: null,
				updatedAt: this.clock(),
			})
			.where(and(eq(mediaItem.stack, stack), eq(mediaItem.status, "queued")))
			.run().changes;
	}

	/**
	 * Drops the rows of files that are gone: rows in a bind that was walked and not seen again, and rows of binds the stack
	 * no longer has. A bind that could not be walked keeps its rows.
	 */
	prune(
		stack: string,
		keep: {
			currentBinds: string[];
			walkedBinds: string[];
			seen: Set<string>;
		},
	): number {
		const gone = this.list(stack)
			.filter(
				(r) =>
					!keep.currentBinds.includes(r.bindHost) ||
					(keep.walkedBinds.includes(r.bindHost) &&
						!keep.seen.has(pathKey(r.bindHost, r.relPath))),
			)
			.map((r) => r.id);
		if (gone.length === 0) return 0;
		return this.db.delete(mediaItem).where(inArray(mediaItem.id, gone)).run()
			.changes;
	}

	counts(stack: string): Record<MediaStatus, number> {
		const out: Record<MediaStatus, number> = {
			needs: 0,
			queued: 0,
			converting: 0,
			done: 0,
			failed: 0,
			plays: 0,
			refused: 0,
		};
		for (const r of this.db
			.select({ status: mediaItem.status })
			.from(mediaItem)
			.where(eq(mediaItem.stack, stack))
			.all())
			out[r.status as MediaStatus] += 1;
		return out;
	}
}

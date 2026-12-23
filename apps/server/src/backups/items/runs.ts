import { randomUUID } from "node:crypto";
import {
	BackupConsistency,
	type BackupRunKind,
	type BackupRunResult,
	type BackupRunView,
	ICLOUD_ITEM_ID,
} from "@neo/shared";
import { and, desc, eq, gte, inArray, lt, type SQL } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { backupRun } from "../../db/schema.js";
import type { JobService } from "../../jobs/service.js";
import { BackupNotes } from "../notes.js";
import type { RunQuery } from "./kinds.js";

type Row = typeof backupRun.$inferSelect;

const view = (row: Row): BackupRunView => {
	const consistency = BackupConsistency.safeParse(row.consistency);
	return {
		id: row.id,
		itemId: row.itemId,
		kind: row.kind,
		trigger: row.trigger,
		startedAt: row.startedAt,
		finishedAt: row.finishedAt,
		result: row.result,
		bytes: row.bytes,
		addedBytes: row.addedBytes,
		keptBytes: row.keptBytes,
		snapshotId: row.snapshotId,
		consistency: consistency.success ? consistency.data : null,
		verifiedAt: row.verifiedAt,
		error: row.error,
		pruned: row.pruned,
		jobId: row.jobId,
		warnings: row.warnings,
	};
};

/**
 * The runs of the kinds that have no table of their own (`backup_run`). A run is a row from the moment its job starts; `settle`
 * brings the rows of finished jobs up to date from the job's result, which is the truth.
 */
export class RunLedger {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
		private readonly jobs: Pick<JobService, "get">,
	) {}

	start(input: {
		itemId: string;
		kind: BackupRunKind;
		trigger: "scheduled" | "manual" | "pre-update";
		jobId: string | null;
		id?: string;
	}): string {
		const id = input.id ?? randomUUID();
		this.db
			.insert(backupRun)
			.values({
				id,
				itemId: input.itemId,
				kind: input.kind,
				trigger: input.trigger,
				startedAt: this.clock(),
				result: "running",
				jobId: input.jobId,
			})
			.run();
		return id;
	}

	/** A run that never started a job: it failed (or was skipped) at once, with the reason. */
	record(input: {
		itemId: string;
		kind: BackupRunKind;
		trigger: "scheduled" | "manual" | "pre-update";
		result: "failed" | "skipped";
		error: string;
	}): string {
		const id = randomUUID();
		const now = this.clock();
		this.db
			.insert(backupRun)
			.values({
				id,
				itemId: input.itemId,
				kind: input.kind,
				trigger: input.trigger,
				startedAt: now,
				finishedAt: now,
				result: input.result,
				error: input.error.slice(0, 500),
				jobId: null,
			})
			.run();
		return id;
	}

	/** The job id of a run that was started before its job existed. */
	attachJob(id: string, jobId: string): void {
		this.db.update(backupRun).set({ jobId }).where(eq(backupRun.id, id)).run();
	}

	/** The item's space used right after this run (see `ItemSpace`). */
	setKept(id: string, keptBytes: number): void {
		this.db
			.update(backupRun)
			.set({ keptBytes })
			.where(eq(backupRun.id, id))
			.run();
	}

	remove(id: string): void {
		this.db.delete(backupRun).where(eq(backupRun.id, id)).run();
	}

	removeOfItem(itemId: string): void {
		this.db.delete(backupRun).where(eq(backupRun.itemId, itemId)).run();
		new BackupNotes(this.db).removeOfItem(itemId);
	}

	get(id: string): BackupRunView | undefined {
		const row = this.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.id, id))
			.get();
		return row ? view(row) : undefined;
	}

	/** Brings the rows of finished jobs up to date. Returns the runs that ended now. */
	settle(): BackupRunView[] {
		const ended: BackupRunView[] = [];
		const rows = this.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.result, "running"))
			.all();
		for (const row of rows) {
			const job = row.jobId ? this.jobs.get(row.jobId) : null;
			let patch: Partial<Row> | null = null;
			const now = this.clock();
			if (!job)
				patch = {
					result: "interrupted",
					error: "The job is gone",
					finishedAt: now,
				};
			else if (job.state === "succeeded") {
				const r = job.result ?? {};
				patch = {
					result: "succeeded",
					finishedAt: job.updatedAt,
					snapshotId: typeof r.snapshotId === "string" ? r.snapshotId : null,
					bytes: typeof r.bytes === "number" ? r.bytes : null,
					addedBytes: typeof r.bytesAdded === "number" ? r.bytesAdded : null,
					consistency: typeof r.consistency === "string" ? r.consistency : null,
					// a note ("retention did not finish") is a remark on a good run, not a failure
					error: typeof r.note === "string" ? r.note : null,
					// files the run left out because they could not be read: its note says which
					warnings:
						typeof r.warnings === "number" && r.warnings > 0
							? Math.floor(r.warnings)
							: 0,
				};
			} else if (job.state === "cancelled" && row.itemId === ICLOUD_ITEM_ID)
				// stopping a copy that takes days is not a failure: the next run goes on where it was
				patch = {
					result: "skipped",
					error: "Stopped",
					finishedAt: job.updatedAt,
				};
			else if (job.state === "failed" || job.state === "cancelled")
				patch = {
					result: "failed",
					error: job.message.slice(0, 500),
					finishedAt: job.updatedAt,
				};
			else if (job.state === "interrupted")
				patch = {
					result: "interrupted",
					error: job.message.slice(0, 500),
					finishedAt: job.updatedAt,
				};
			if (!patch) continue;
			this.db
				.update(backupRun)
				.set(patch)
				.where(eq(backupRun.id, row.id))
				.run();
			const done = this.get(row.id);
			if (done) ended.push(done);
		}
		return ended;
	}

	/** Runs of the given items (all, when `itemIds` is absent), newest first. Settles first. */
	list(query: RunQuery, itemIds?: string[]): BackupRunView[] {
		this.settle();
		const where: SQL[] = [];
		if (query.itemId) where.push(eq(backupRun.itemId, query.itemId));
		else if (itemIds) {
			if (itemIds.length === 0) return [];
			where.push(inArray(backupRun.itemId, itemIds));
		}
		if (query.kinds?.length) where.push(inArray(backupRun.kind, query.kinds));
		if (query.results?.length)
			where.push(inArray(backupRun.result, query.results));
		if (query.before !== undefined)
			where.push(lt(backupRun.startedAt, query.before));
		if (query.since !== undefined)
			where.push(gte(backupRun.startedAt, query.since));
		return this.db
			.select()
			.from(backupRun)
			.where(and(...where))
			.orderBy(desc(backupRun.startedAt), desc(backupRun.id))
			.limit(query.limit)
			.all()
			.map(view);
	}

	/**
	 * Brings the `pruned` mark of the item's succeeded runs in line with a list of snapshots (`present`, full ids) that was read
	 * from the repository, starting at `readAt`: a run whose snapshot is not in it is marked, one that is in it is not (a mark
	 * that an earlier, wrong reading left is taken back). A run that ended at or after the moment the read began is left as it is: its snapshot
	 * cannot be expected in a list that was read before it was made.
	 */
	markPruned(itemId: string, present: Set<string>, readAt: number): void {
		// the rows of finished jobs get their snapshot and end first
		this.settle();
		const rows = this.db
			.select()
			.from(backupRun)
			.where(
				and(eq(backupRun.itemId, itemId), eq(backupRun.result, "succeeded")),
			)
			.all();
		for (const row of rows) {
			if (!row.snapshotId) continue;
			if (row.finishedAt === null || row.finishedAt >= readAt) continue;
			const id = row.snapshotId;
			const there = [...present].some(
				(p) => p.startsWith(id) || id.startsWith(p),
			);
			if (row.pruned === !there) continue;
			this.db
				.update(backupRun)
				.set({ pruned: !there })
				.where(eq(backupRun.id, row.id))
				.run();
		}
	}

	/** Records the result of a verification on the run that made the snapshot. */
	markVerified(snapshotId: string, at: number): void {
		this.db
			.update(backupRun)
			.set({ verifiedAt: at })
			.where(eq(backupRun.snapshotId, snapshotId))
			.run();
	}

	/** `running` rows of a result, for tests. */
	count(result?: BackupRunResult): number {
		const rows = this.db.select().from(backupRun).all();
		return result
			? rows.filter((r) => r.result === result).length
			: rows.length;
	}
}

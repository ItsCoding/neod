import { randomUUID } from "node:crypto";
import type {
	ChangelogReport,
	ChangelogStatus,
	MaintenanceTargetKind,
} from "@neo/shared";
import { and, desc, eq, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { changelogReport } from "../db/schema.js";

/** Reports older than this are deleted (spec 7.5). */
export const REPORT_KEEP_MS = 180 * 86_400_000;

/** What `put` takes: a report without the id (made here) and the time (given, so a run's reports share a clock). */
export type NewReport = Omit<ChangelogReport, "id">;

export interface ReportStore {
	/** The newest report of a target, whatever its update set was. */
	latest(kind: MaintenanceTargetKind, ref: string): ChangelogReport | null;
	/** The newest report of a target for exactly this update set. */
	byHash(
		kind: MaintenanceTargetKind,
		ref: string,
		hash: string,
	): ChangelogReport | null;
	get(id: string): ChangelogReport | null;
	/** Newest first. */
	list(limit?: number): ChangelogReport[];
	put(report: NewReport): ChangelogReport;
	/** Deletes the reports made before `olderThan`; returns how many. */
	prune(olderThan: number): number;
}

/** A status that ends the matter for an update set: the weekly run does not make another report for it. */
export const COVERING: readonly ChangelogStatus[] = ["ok", "no-versions"];

type Selected = typeof changelogReport.$inferSelect;

function toReport(row: Selected): ChangelogReport {
	return {
		id: row.id,
		targetKind: row.targetKind as MaintenanceTargetKind,
		targetRef: row.targetRef,
		title: row.title,
		updateHash: row.updateHash,
		status: row.status as ChangelogReport["status"],
		risk: row.risk as ChangelogReport["risk"],
		summary: row.summary,
		breaking: row.breaking,
		actions: row.actions,
		sources: row.sources,
		read: row.read,
		model: row.model,
		inputTokens: row.inputTokens,
		outputTokens: row.outputTokens,
		webSearches: row.webSearches,
		webFetches: row.webFetches,
		costMicros: row.costMicros,
		createdAt: row.createdAt,
		jobId: row.jobId,
	};
}

export function createReportStore(db: Db): ReportStore {
	const get = (id: string): ChangelogReport | null => {
		const row = db
			.select()
			.from(changelogReport)
			.where(eq(changelogReport.id, id))
			.get();
		return row ? toReport(row) : null;
	};
	return {
		get,
		latest(kind, ref) {
			const row = db
				.select()
				.from(changelogReport)
				.where(
					and(
						eq(changelogReport.targetKind, kind),
						eq(changelogReport.targetRef, ref),
					),
				)
				.orderBy(desc(changelogReport.createdAt), desc(changelogReport.id))
				.limit(1)
				.get();
			return row ? toReport(row) : null;
		},
		byHash(kind, ref, hash) {
			const row = db
				.select()
				.from(changelogReport)
				.where(
					and(
						eq(changelogReport.targetKind, kind),
						eq(changelogReport.targetRef, ref),
						eq(changelogReport.updateHash, hash),
					),
				)
				.orderBy(desc(changelogReport.createdAt), desc(changelogReport.id))
				.limit(1)
				.get();
			return row ? toReport(row) : null;
		},
		list(limit = 200) {
			return db
				.select()
				.from(changelogReport)
				.orderBy(desc(changelogReport.createdAt), desc(changelogReport.id))
				.limit(Math.max(1, Math.min(limit, 1000)))
				.all()
				.map(toReport);
		},
		put(report) {
			const id = randomUUID();
			db.insert(changelogReport)
				.values({
					id,
					targetKind: report.targetKind,
					targetRef: report.targetRef,
					title: report.title,
					updateHash: report.updateHash,
					status: report.status,
					risk: report.risk,
					summary: report.summary,
					breaking: report.breaking,
					actions: report.actions,
					sources: report.sources,
					read: report.read,
					model: report.model,
					inputTokens: report.inputTokens,
					outputTokens: report.outputTokens,
					webSearches: report.webSearches,
					webFetches: report.webFetches,
					costMicros: report.costMicros,
					createdAt: report.createdAt,
					jobId: report.jobId,
				})
				.run();
			const stored = get(id);
			if (!stored) throw new Error("the report was not stored");
			return stored;
		},
		prune(olderThan) {
			return db
				.delete(changelogReport)
				.where(lt(changelogReport.createdAt, olderThan))
				.run().changes;
		},
	};
}

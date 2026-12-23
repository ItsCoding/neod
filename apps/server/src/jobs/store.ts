import {
	hideRiskKey,
	JobKind,
	type JobState,
	type JobStep,
	type JobView,
} from "@neo/shared";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { job } from "../db/schema.js";

type Row = typeof job.$inferSelect;

export const ACTIVE_STATES: JobState[] = ["queued", "running"];
export const isFinal = (state: JobState): boolean =>
	!ACTIVE_STATES.includes(state);

export type JobRunMode = "in-process" | "runner";

/** Changes to a job row. `updatedAt` is set by the store. */
export interface JobPatch {
	state?: JobState;
	progress?: number | null;
	message?: string;
	steps?: JobStep[];
	result?: Record<string, unknown> | null;
	remote?: "pending" | "cancel";
}

/**
 * The job table. A kind outside `JobKind` (the `test.sleep` kind of `NEO_TEST_JOBS=1`) is shown as `disk.export`,
 * the kind whose screen is a plain progress row, so the API's output schema holds.
 */
export class JobStore {
	constructor(private readonly db: Db) {}

	insert(row: {
		id: string;
		kind: string;
		target: string | null;
		steps: JobStep[];
		params: unknown;
		runner: JobRunMode;
		now: number;
		/** The other box the job works on. */
		box?: string;
	}): void {
		this.db
			.insert(job)
			.values({
				id: row.id,
				kind: row.kind,
				state: "queued",
				progress: null,
				message: "",
				createdAt: row.now,
				updatedAt: row.now,
				target: row.target,
				steps: row.steps,
				params: row.params,
				runner: row.runner,
				...(row.box ? { box: row.box } : {}),
			})
			.run();
	}

	/** Updates a job that is not final yet; a final job is never changed again. Returns whether a row changed. */
	update(id: string, patch: JobPatch, now: number): boolean {
		const values: Partial<typeof job.$inferInsert> = { updatedAt: now };
		if (patch.state !== undefined) values.state = patch.state;
		if (patch.progress !== undefined)
			values.progress =
				patch.progress === null ? null : Math.round(patch.progress);
		if (patch.message !== undefined) values.message = patch.message;
		if (patch.steps !== undefined) values.steps = patch.steps;
		if (patch.result !== undefined) values.result = patch.result ?? undefined;
		if (patch.remote !== undefined) values.remote = patch.remote;
		const result = this.db
			.update(job)
			.set(values)
			.where(and(eq(job.id, id), inArray(job.state, ACTIVE_STATES)))
			.run();
		return result.changes > 0;
	}

	row(id: string): Row | null {
		return this.db.select().from(job).where(eq(job.id, id)).get() ?? null;
	}

	get(id: string): JobView | null {
		const row = this.row(id);
		return row ? toView(row) : null;
	}

	list(filter: { active?: boolean; kind?: string } = {}): JobView[] {
		const conditions = [];
		if (filter.active) conditions.push(inArray(job.state, ACTIVE_STATES));
		if (filter.kind) conditions.push(eq(job.kind, filter.kind));
		return this.db
			.select()
			.from(job)
			.where(conditions.length > 0 ? and(...conditions) : undefined)
			.orderBy(desc(job.createdAt), desc(job.id))
			.all()
			.map(toView);
	}

	/** The newest job of `kind` that is over (in any final state), or null: one row, not the history of the kind. */
	newestFinal(kind: string): JobView | null {
		const row = this.db
			.select()
			.from(job)
			.where(and(eq(job.kind, kind), notInArray(job.state, ACTIVE_STATES)))
			.orderBy(desc(job.createdAt), desc(job.id))
			.limit(1)
			.get();
		return row ? toView(row) : null;
	}

	/**
	 * The jobs of `kinds` whose parameters name `stackId` (`params.stackId`), newest first. The stack id, not its name:
	 * a stack that was deleted and made again under the same name does not inherit the old one's jobs.
	 */
	forStack(
		stackId: string,
		kinds: string[],
	): { view: JobView; params: Record<string, unknown> }[] {
		return this.db
			.select()
			.from(job)
			.where(
				and(
					inArray(job.kind, kinds),
					sql`json_extract(${job.params}, '$.stackId') = ${stackId}`,
				),
			)
			.orderBy(desc(job.createdAt), desc(job.id))
			.all()
			.map((row) => ({
				view: toView(row),
				params:
					row.params && typeof row.params === "object"
						? (row.params as Record<string, unknown>)
						: {},
			}));
	}

	/** The ids among `ids` whose job is final. */
	finalAmong(ids: string[]): string[] {
		if (ids.length === 0) return [];
		return this.db
			.select({ id: job.id })
			.from(job)
			.where(and(inArray(job.id, ids), notInArray(job.state, ACTIVE_STATES)))
			.all()
			.map((r) => r.id);
	}

	/** Deletes the rows of the jobs in `ids` that are final; returns the ids it deleted. */
	deleteFinal(ids: string[]): string[] {
		if (ids.length === 0) return [];
		return this.db
			.delete(job)
			.where(and(inArray(job.id, ids), notInArray(job.state, ACTIVE_STATES)))
			.returning({ id: job.id })
			.all()
			.map((r) => r.id);
	}

	activeRows(): Row[] {
		return this.db
			.select()
			.from(job)
			.where(inArray(job.state, ACTIVE_STATES))
			.all();
	}
}

export function toView(row: Row): JobView {
	const kind = JobKind.safeParse(row.kind);
	return {
		id: row.id,
		kind: kind.success ? kind.data : "disk.export",
		state: row.state as JobState,
		progress: row.progress,
		message: row.message ?? "",
		steps: row.steps ?? [],
		target: row.target,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		result: row.result ? withoutSecrets(row.result) : null,
	};
}

/** The result of a deploy an older neod ran spells passwords out in its risk keys: they are hidden as the job is read. */
export function withoutSecrets(
	result: NonNullable<JobView["result"]>,
): NonNullable<JobView["result"]> {
	const keys = result.riskKeys;
	return Array.isArray(keys)
		? { ...result, riskKeys: keys.map((key) => hideRiskKey(String(key))) }
		: result;
}

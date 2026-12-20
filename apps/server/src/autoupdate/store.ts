import { randomUUID } from "node:crypto";
import {
	AutoUpdateDefaults,
	type AutoUpdateKind,
	type AutoUpdateOutcome,
	type AutoUpdateOverrides,
	DEFAULT_AUTO_UPDATE,
	type HeldPart,
	type RunStep,
	type SafetyRef,
	type SudoCheck,
} from "@neo/shared";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { autoUpdateItem, autoUpdateRun, setting } from "../db/schema.js";

export type ItemRow = typeof autoUpdateItem.$inferSelect;
export type RunRow = typeof autoUpdateRun.$inferSelect;

const DEFAULTS_KEY = "autoUpdate.defaults";
/** The newest runs kept per item. */
const KEEP_RUNS = 50;

export interface RunFinish {
	outcome: AutoUpdateOutcome;
	summary: string;
	held: HeldPart[];
	safety: SafetyRef | null;
	level: "warn" | "error" | null;
	rebootWaiting: boolean;
}

export interface RunPatch {
	steps?: RunStep[];
	held?: HeldPart[];
	safety?: SafetyRef | null;
	jobId?: string | null;
}

/** The rows of `auto_update_item` and `auto_update_run`, and the defaults setting. */
export class AutoUpdateStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	defaults(): AutoUpdateDefaults {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, DEFAULTS_KEY))
			.get();
		const stored = AutoUpdateDefaults.safeParse(row?.value);
		return stored.success ? stored.data : DEFAULT_AUTO_UPDATE;
	}

	setDefaults(next: AutoUpdateDefaults): void {
		const value = AutoUpdateDefaults.parse(next);
		const now = this.clock();
		this.db
			.insert(setting)
			.values({ key: DEFAULTS_KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}

	upsertItem(kind: AutoUpdateKind, ref: string, name: string): ItemRow {
		const now = this.clock();
		this.db
			.insert(autoUpdateItem)
			.values({
				id: randomUUID(),
				kind,
				ref,
				name,
				overrides: {},
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: [autoUpdateItem.kind, autoUpdateItem.ref],
				set: { name, updatedAt: now },
			})
			.run();
		return this.db
			.select()
			.from(autoUpdateItem)
			.where(and(eq(autoUpdateItem.kind, kind), eq(autoUpdateItem.ref, ref)))
			.get() as ItemRow;
	}

	item(id: string): ItemRow | null {
		return (
			this.db
				.select()
				.from(autoUpdateItem)
				.where(eq(autoUpdateItem.id, id))
				.get() ?? null
		);
	}

	items(): ItemRow[] {
		return this.db.select().from(autoUpdateItem).all();
	}

	removeItem(id: string): void {
		this.db.delete(autoUpdateItem).where(eq(autoUpdateItem.id, id)).run();
	}

	setOverrides(id: string, overrides: AutoUpdateOverrides): void {
		this.db
			.update(autoUpdateItem)
			.set({ overrides, updatedAt: this.clock() })
			.where(eq(autoUpdateItem.id, id))
			.run();
	}

	setNextDue(id: string, nextDue: number | null): void {
		this.db
			.update(autoUpdateItem)
			.set({ nextDue })
			.where(eq(autoUpdateItem.id, id))
			.run();
	}

	hold(id: string, reason: string): void {
		const now = this.clock();
		this.db
			.update(autoUpdateItem)
			.set({ holdReason: reason, heldAt: now, updatedAt: now })
			.where(eq(autoUpdateItem.id, id))
			.run();
	}

	release(id: string): void {
		this.db
			.update(autoUpdateItem)
			.set({ holdReason: null, heldAt: null, updatedAt: this.clock() })
			.where(eq(autoUpdateItem.id, id))
			.run();
	}

	setSudoCheck(id: string, check: SudoCheck | null): void {
		this.db
			.update(autoUpdateItem)
			.set({ sudoCheck: check, updatedAt: this.clock() })
			.where(eq(autoUpdateItem.id, id))
			.run();
	}

	/** The run takes its slot from the moment it starts: `last_run_at` is the start of the latest run. */
	startRun(itemId: string, runId: string, jobId: string | null): RunRow {
		const now = this.clock();
		this.db
			.insert(autoUpdateRun)
			.values({
				id: runId,
				itemId,
				jobId,
				startedAt: now,
				steps: [],
				held: [],
			})
			.run();
		this.db
			.update(autoUpdateItem)
			.set({ lastRunId: runId, lastRunAt: now })
			.where(eq(autoUpdateItem.id, itemId))
			.run();
		return this.run(runId) as RunRow;
	}

	updateRun(runId: string, patch: RunPatch): void {
		const set: Partial<typeof autoUpdateRun.$inferInsert> = {};
		if (patch.steps !== undefined) set.steps = patch.steps;
		if (patch.held !== undefined) set.held = patch.held;
		if (patch.safety !== undefined) set.safety = patch.safety;
		if (patch.jobId !== undefined) set.jobId = patch.jobId;
		if (Object.keys(set).length === 0) return;
		this.db
			.update(autoUpdateRun)
			.set(set)
			.where(eq(autoUpdateRun.id, runId))
			.run();
	}

	finishRun(runId: string, r: RunFinish): void {
		this.db
			.update(autoUpdateRun)
			.set({
				finishedAt: this.clock(),
				outcome: r.outcome,
				summary: r.summary,
				held: r.held,
				safety: r.safety,
				level: r.level,
				rebootWaiting: r.rebootWaiting,
			})
			.where(eq(autoUpdateRun.id, runId))
			.run();
	}

	markSeen(runId: string): void {
		this.db
			.update(autoUpdateRun)
			.set({ seen: true })
			.where(eq(autoUpdateRun.id, runId))
			.run();
	}

	/**
	 * A later run merged the safety snapshot this run left owed: the run no longer lists it as its copy, and its summary says
	 * the merge came later (the summary of a run that could not merge said it could not).
	 */
	mergedLater(runId: string): void {
		const run = this.run(runId);
		if (!run?.safety) return;
		const note = " (merged later)";
		this.db
			.update(autoUpdateRun)
			.set({
				safety: null,
				// the summaries are kept short (300): the note is what must not be cut
				summary: `${run.summary.slice(0, 300 - note.length)}${note}`,
			})
			.where(eq(autoUpdateRun.id, runId))
			.run();
	}

	run(id: string): RunRow | null {
		return (
			this.db
				.select()
				.from(autoUpdateRun)
				.where(eq(autoUpdateRun.id, id))
				.get() ?? null
		);
	}

	/** Newest first. */
	runs(filter: { itemId?: string; limit: number }): RunRow[] {
		return this.db
			.select()
			.from(autoUpdateRun)
			.where(
				filter.itemId ? eq(autoUpdateRun.itemId, filter.itemId) : undefined,
			)
			.orderBy(desc(autoUpdateRun.startedAt), sql`rowid desc`)
			.limit(filter.limit)
			.all();
	}

	/** Runs without an outcome. */
	openRuns(): RunRow[] {
		return this.db
			.select()
			.from(autoUpdateRun)
			.where(isNull(autoUpdateRun.outcome))
			.orderBy(autoUpdateRun.startedAt)
			.all();
	}

	/** Keeps the newest 50 runs of the item. */
	prune(itemId: string): void {
		const old = this.runs({ itemId, limit: 10_000 }).slice(KEEP_RUNS);
		for (const r of old)
			this.db.delete(autoUpdateRun).where(eq(autoUpdateRun.id, r.id)).run();
	}
}

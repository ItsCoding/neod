import { and, asc, eq, gte, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { sleepEvent, sleepTarget } from "../db/schema.js";
import type { SleepEventRow, SleepRecord } from "./engine.js";

/** How long the wake history is kept (spec 4). */
export const HISTORY_MS = 30 * 86_400_000;

/** The rows of the stacks in `sleep_target` and `sleep_event`; `ref` is the stack id. */
export class SleepStore {
	constructor(private readonly db: Db) {}

	private where(ref: string) {
		return and(eq(sleepTarget.kind, "stack"), eq(sleepTarget.ref, ref));
	}

	get(ref: string): { enabled: boolean; record: SleepRecord } | null {
		const row = this.db.select().from(sleepTarget).where(this.where(ref)).get();
		if (!row) return null;
		return {
			enabled: row.enabled,
			record: {
				settings: {
					idleMinutes: row.idleMinutes,
					mode: row.mode,
					readyPath: row.readyPath,
					readyTimeout: row.readyTimeout,
					ignorePaths: row.ignorePaths,
					policies: row.policies,
				},
				state: row.state,
				stateSince: row.stateSince,
				lastActivityAt: row.lastActivityAt,
				keepUntil: row.keepUntil,
				lastError: row.lastError,
			},
		};
	}

	save(ref: string, record: SleepRecord, enabled = true): void {
		const { settings, ...state } = record;
		const value = {
			enabled,
			idleMinutes: settings.idleMinutes,
			mode: settings.mode,
			readyPath: settings.readyPath,
			readyTimeout: settings.readyTimeout,
			ignorePaths: settings.ignorePaths,
			policies: settings.policies,
			...state,
		};
		this.db
			.insert(sleepTarget)
			.values({ kind: "stack", ref, ...value })
			.onConflictDoUpdate({
				target: [sleepTarget.kind, sleepTarget.ref],
				set: value,
			})
			.run();
	}

	/** The stack is gone: its switch and history with it. */
	remove(ref: string): void {
		this.db.delete(sleepTarget).where(this.where(ref)).run();
		this.db
			.delete(sleepEvent)
			.where(and(eq(sleepEvent.kind, "stack"), eq(sleepEvent.ref, ref)))
			.run();
	}

	addEvent(ref: string, event: SleepEventRow): void {
		this.db
			.insert(sleepEvent)
			.values({ kind: "stack", ref, ...event })
			.run();
	}

	/** Oldest first. */
	events(ref: string, since: number): SleepEventRow[] {
		return this.db
			.select({
				at: sleepEvent.at,
				event: sleepEvent.event,
				tier: sleepEvent.tier,
				durationMs: sleepEvent.durationMs,
			})
			.from(sleepEvent)
			.where(
				and(
					eq(sleepEvent.kind, "stack"),
					eq(sleepEvent.ref, ref),
					gte(sleepEvent.at, since),
				),
			)
			.orderBy(asc(sleepEvent.at), asc(sleepEvent.id))
			.all();
	}

	prune(now: number): void {
		this.db
			.delete(sleepEvent)
			.where(lt(sleepEvent.at, now - HISTORY_MS))
			.run();
	}
}

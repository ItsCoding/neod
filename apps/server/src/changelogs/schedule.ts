import {
	ChangelogSchedule,
	DEFAULT_CHANGELOG_SCHEDULE,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { lastPlanned, nextPlanned } from "../backups/time.js";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// The weekly changelog run (spec 7.4): a setting, `changelogSchedule {enabled, weekday, time}` (host time, default Sunday 06:00),
// and a loop that looks once a minute (modelled on `backups/scheduler.ts`, with `backups/time.ts` for the weekday math). A run
// that was due while neo was down is made once, within 24 hours; after that it waits for the next week.

export const SCHEDULE_KEY = "maintenance.changelogSchedule";
/** The planned time that was last run (or let go), so a restart does not run it again. */
export const LAST_RUN_KEY = "maintenance.changelogSchedule.last";
const DAY_MS = 86_400_000;

function readJson(db: Db, key: string): unknown {
	return db.select().from(setting).where(eq(setting.key, key)).get()?.value;
}

function writeJson(db: Db, key: string, value: unknown, now: number): void {
	db.insert(setting)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}

/** The stored schedule; anything missing or no longer valid is the default. */
export function readSchedule(db: Db): ChangelogSchedule {
	const stored = ChangelogSchedule.safeParse(readJson(db, SCHEDULE_KEY));
	return stored.success ? stored.data : { ...DEFAULT_CHANGELOG_SCHEDULE };
}

const lastRun = (db: Db): number | null => {
	const value = readJson(db, LAST_RUN_KEY);
	return typeof value === "number" && Number.isFinite(value) ? value : null;
};

/** The planned time at or before `now` under a schedule, or null when it is off. */
export function plannedBefore(
	schedule: ChangelogSchedule,
	now: number,
	zone: string,
): number | null {
	return schedule.enabled
		? lastPlanned(now, schedule.time, [schedule.weekday], zone)
		: null;
}

/** The next planned time after `now`, or null when the schedule is off. */
export function nextRun(
	schedule: ChangelogSchedule,
	now: number,
	zone: string,
): number | null {
	return schedule.enabled
		? nextPlanned(now, schedule.time, [schedule.weekday], zone)
		: null;
}

/**
 * Stores a new schedule. What was planned before now under it is not owed: the owner who sets Monday 08:00 on Monday at 09:00
 * does not get a run at once (that costs money), only the next Monday.
 */
export function writeSchedule(
	db: Db,
	value: ChangelogSchedule,
	now: number,
	zone: string,
): ChangelogSchedule {
	const checked = ChangelogSchedule.safeParse(value);
	if (!checked.success)
		throw new NeoError("INVALID", "That is not a valid schedule");
	writeJson(db, SCHEDULE_KEY, checked.data, now);
	const planned = plannedBefore(checked.data, now, zone);
	if (planned !== null) writeJson(db, LAST_RUN_KEY, planned, now);
	return checked.data;
}

export interface ChangelogSchedulerDeps {
	db: Db;
	clock: () => number;
	zone: () => string;
	/**
	 * Starts the run of every group without a report. Rejects with CONFLICT while a run is going (tried again at the next
	 * tick), with anything else when it cannot start (the planned time is let go).
	 */
	start(): Promise<unknown>;
	/** Every minute. */
	intervalMs?: number;
	/** False: not yet (the catch-up gate after neo started); the tick does nothing. Default: always. */
	gate?: () => boolean;
	onError?: (what: string, error: unknown) => void;
}

export interface ChangelogScheduler {
	start(): void;
	stop(): void;
	/** One look at the clock; resolves when a run it started has begun. */
	tick(): Promise<"started" | "waiting" | "late" | "none">;
}

export function createChangelogScheduler(
	deps: ChangelogSchedulerDeps,
): ChangelogScheduler {
	let timer: ReturnType<typeof setInterval> | undefined;
	let ticking = false;
	const tick: ChangelogScheduler["tick"] = async () => {
		if (ticking || (deps.gate && !deps.gate())) return "none";
		ticking = true;
		try {
			const now = deps.clock();
			const planned = plannedBefore(readSchedule(deps.db), now, deps.zone());
			if (planned === null) return "none";
			const last = lastRun(deps.db);
			if (last === null) {
				// A first look: nothing before now is owed.
				writeJson(deps.db, LAST_RUN_KEY, planned, now);
				return "none";
			}
			if (last >= planned) return "none";
			if (now - planned > DAY_MS) {
				writeJson(deps.db, LAST_RUN_KEY, planned, now);
				return "late";
			}
			try {
				await deps.start();
			} catch (error) {
				if (error instanceof NeoError && error.code === "CONFLICT")
					return "waiting";
				deps.onError?.("the scheduled changelog run could not start", error);
				writeJson(deps.db, LAST_RUN_KEY, planned, now);
				return "late";
			}
			writeJson(deps.db, LAST_RUN_KEY, planned, now);
			return "started";
		} finally {
			ticking = false;
		}
	};
	const safeTick = () =>
		void tick().catch((error) =>
			deps.onError?.("the changelog schedule failed", error),
		);
	return {
		tick,
		start() {
			if (timer) return;
			timer = setInterval(safeTick, deps.intervalMs ?? 60_000);
			timer.unref?.();
			safeTick();
		},
		stop() {
			if (timer) clearInterval(timer);
			timer = undefined;
		},
	};
}

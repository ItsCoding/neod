import { MemoryKeepMonths } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import type { Removal } from "./remove.js";

// How long conversations are kept (3, 6, 12 or 24 months, or no limit; 12 unless the owner chose), and the round that does it
// at the start and once a day. A round first finishes deletions that were cut off.

const SETTING_KEY = "memory.keep";
const DEFAULT_MONTHS = 12;
const DAY_MS = 24 * 60 * 60_000;

const Stored = z.strictObject({ keepMonths: MemoryKeepMonths });

/** `now` minus so many calendar months (UTC); the last day of a shorter month. */
export function monthsBefore(now: number, months: number): number {
	const date = new Date(now);
	const day = date.getUTCDate();
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() - months);
	const days = new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
	).getUTCDate();
	date.setUTCDate(Math.min(day, days));
	return date.getTime();
}

export interface Keep {
	/** Null: no limit. */
	months(): MemoryKeepMonths;
	setMonths(months: MemoryKeepMonths): void;
	/** One round. */
	run(): Promise<void>;
	/** A round now and one every day, until `stop`. */
	start(): void;
	stop(): void;
}

export function createKeep(deps: {
	db: Db;
	clock: () => number;
	removal: Pick<Removal, "finish" | "deleteBefore">;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	/** Told of every change of the keep time (a restore of an older backup would lose it). */
	changed?: () => void;
	/** True while nothing may go by age (a keep time that a restore brought back); noted deletions are still finished. */
	held?: () => boolean;
	/** For tests. */
	everyMs?: number;
}): Keep {
	const { db, clock, removal } = deps;
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | null = null;

	const months = (): MemoryKeepMonths => {
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, SETTING_KEY))
			.get();
		if (!row) return DEFAULT_MONTHS;
		// a setting that does not read must not delete anything
		const read = Stored.safeParse(row.value);
		return read.success ? read.data.keepMonths : null;
	};

	const run = () => {
		running ??= (async () => {
			await removal.finish();
			const keep = months();
			if (keep !== null && !deps.held?.())
				await removal.deleteBefore(monthsBefore(clock(), keep));
		})().finally(() => {
			running = null;
		});
		return running;
	};

	const round = () =>
		void run().catch((error) => {
			// the name of the error only: a message may hold a path
			deps.log?.("memory: old conversations could not be deleted", {
				code: (error as Error).name,
			});
		});

	return {
		months,
		setMonths(next) {
			const value = Stored.parse({ keepMonths: next });
			db.insert(setting)
				.values({ key: SETTING_KEY, value, updatedAt: clock() })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value, updatedAt: clock() },
				})
				.run();
			deps.changed?.();
		},
		run,
		start() {
			if (timer) return;
			round();
			timer = setInterval(round, deps.everyMs ?? DAY_MS);
			timer.unref();
		},
		stop() {
			clearInterval(timer);
			timer = undefined;
		},
	};
}

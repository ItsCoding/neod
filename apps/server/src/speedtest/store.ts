import {
	DEFAULT_SPEEDTEST_INTERVAL_MINUTES,
	type SpeedtestHistory,
	type SpeedtestRange,
	type SpeedtestRun,
	SpeedtestSettings,
	type SpeedtestSummary,
} from "@neo/shared";
import {
	and,
	asc,
	desc,
	eq,
	getTableColumns,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	max,
	sql,
} from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting, speedtestRun } from "../db/schema.js";
import { percentile } from "./stats.js";

// Persistence of the speed test: the runs (`speedtest_run`) and the schedule (`speedtest.settings` in the settings store).
// Runs are kept a year under a hard row cap; the points of a run are dropped after 90 days, its summary stays for the history.

const DAY = 86_400_000;
export const RUN_RETENTION_MS = 365 * DAY;
export const POINTS_RETENTION_MS = 90 * DAY;
export const RUN_ROW_CAP = 5000;
const SETTINGS_KEY = "speedtest.settings";
export const INTERRUPTED = "neod was stopped during the test";

const RANGE_MS: Record<SpeedtestRange, number> = {
	"24h": DAY,
	"7d": 7 * DAY,
	"30d": 30 * DAY,
	"1y": 365 * DAY,
};

type Row = typeof speedtestRun.$inferSelect;

const { points: _points, ...SUMMARY_COLUMNS } = getTableColumns(speedtestRun);

const toRun = (row: Row): SpeedtestRun => ({
	...row,
	scores: row.scores ?? null,
	points: row.points ?? null,
});

export class SpeedtestStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number = Date.now,
	) {}

	insert(run: SpeedtestRun): void {
		this.db.insert(speedtestRun).values(run).run();
	}

	update(id: string, patch: Partial<SpeedtestRun>): void {
		const { id: _id, ...values } = patch;
		if (Object.keys(values).length === 0) return;
		this.db
			.update(speedtestRun)
			.set(values)
			.where(eq(speedtestRun.id, id))
			.run();
	}

	get(id: string): SpeedtestRun | null {
		const row = this.db
			.select()
			.from(speedtestRun)
			.where(eq(speedtestRun.id, id))
			.get();
		return row ? toRun(row) : null;
	}

	/** The newest run that has numbers: `ok` or `partial`, with its points. */
	latest(): SpeedtestRun | null {
		const row = this.db
			.select()
			.from(speedtestRun)
			.where(inArray(speedtestRun.status, ["ok", "partial"]))
			.orderBy(desc(speedtestRun.startedAt))
			.limit(1)
			.get();
		return row ? toRun(row) : null;
	}

	/** The start of the newest run of any status: the scheduler counts its interval from there. */
	lastStartedAt(): number | null {
		return (
			this.db
				.select({ at: max(speedtestRun.startedAt) })
				.from(speedtestRun)
				.get()?.at ?? null
		);
	}

	history(range: SpeedtestRange, now: number): SpeedtestHistory {
		const rows = this.db
			.select(SUMMARY_COLUMNS)
			.from(speedtestRun)
			.where(
				and(
					gte(speedtestRun.startedAt, now - RANGE_MS[range]),
					// a run in progress has no finish time yet: `state.running` shows it, the history does not list it
					isNotNull(speedtestRun.finishedAt),
				),
			)
			.orderBy(asc(speedtestRun.startedAt))
			.all();
		const runs: SpeedtestSummary[] = rows.map((r) => ({
			...r,
			scores: r.scores ?? null,
		}));
		const measured = runs.filter(
			(r) => r.status === "ok" || r.status === "partial",
		);
		const spread = (pick: (r: SpeedtestSummary) => number | null) => {
			const xs = measured.map(pick).filter((x): x is number => x !== null);
			const p10 = percentile(xs, 10);
			const p50 = percentile(xs, 50);
			const p90 = percentile(xs, 90);
			return p10 === null || p50 === null || p90 === null
				? null
				: { p10, p50, p90 };
		};
		return {
			runs,
			p: {
				down: spread((r) => r.downBps),
				up: spread((r) => r.upBps),
				latency: spread((r) => r.latencyMs),
			},
		};
	}

	/** Removes runs older than a year, keeps the newest `cap`, and drops the points of runs older than 90 days. */
	prune(now: number, options: { cap?: number } = {}): void {
		const cap = options.cap ?? RUN_ROW_CAP;
		this.db.transaction((tx) => {
			tx.delete(speedtestRun)
				.where(lt(speedtestRun.startedAt, now - RUN_RETENTION_MS))
				.run();
			tx.run(
				sql`delete from ${speedtestRun} where ${speedtestRun.id} in (select ${speedtestRun.id} from ${speedtestRun} order by ${speedtestRun.startedAt} desc, ${speedtestRun.id} desc limit -1 offset ${cap})`,
			);
			tx.update(speedtestRun)
				.set({ points: null })
				.where(
					and(
						lt(speedtestRun.startedAt, now - POINTS_RETENTION_MS),
						sql`${speedtestRun.points} is not null`,
					),
				)
				.run();
		});
	}

	/** The schedule. The default (every 6 hours) is written the first time it is read. */
	settings(): SpeedtestSettings {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, SETTINGS_KEY))
			.get();
		if (!row)
			return this.setSettings({
				intervalMinutes: DEFAULT_SPEEDTEST_INTERVAL_MINUTES,
			});
		const parsed = SpeedtestSettings.safeParse(row.value);
		return parsed.success
			? parsed.data
			: { intervalMinutes: DEFAULT_SPEEDTEST_INTERVAL_MINUTES };
	}

	setSettings(next: SpeedtestSettings): SpeedtestSettings {
		const value = SpeedtestSettings.parse(next);
		const now = this.clock();
		this.db
			.insert(setting)
			.values({ key: SETTINGS_KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
		return value;
	}

	/** A run still without `finished_at` when neo starts was cut off by a stop or a crash. */
	closeInterrupted(now: number): void {
		this.db
			.update(speedtestRun)
			.set({ status: "failed", error: INTERRUPTED, finishedAt: now })
			.where(isNull(speedtestRun.finishedAt))
			.run();
	}
}

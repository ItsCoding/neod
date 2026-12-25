import type { DiskAppKind, DiskDayKey } from "@neo/shared";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	diskAppDay,
	diskCountState,
	diskDrive,
	diskDriveDay,
	diskProgramDay,
} from "../db/schema.js";

// The tables the counting writes (`drizzle/0100_drive_use.sql`). Of `disk_drive` and `disk_drive_day` it sets only its own
// columns: the drive health writes the same rows.

export interface AppSum {
	box: string;
	day: DiskDayKey;
	kind: DiskAppKind;
	app: string;
	part: string;
	read: number;
	write: number;
}

export interface DaySum {
	box: string;
	drive: string;
	day: DiskDayKey;
	read: number;
	write: number;
	coveredMs: number;
}

/** What a drive's own row gains: neod's count of what was written to it, and since when. */
export interface OwnSum {
	box: string;
	drive: string;
	driveId: string;
	bytes: number;
	since: number;
	seenAt: number;
}

export interface CountStateRow {
	box: string;
	bootId: string;
	uptimeMs: number;
	wallMs: number;
	state: unknown;
}

export interface Changes {
	states: CountStateRow[];
	apps: AppSum[];
	days: DaySum[];
	drives: OwnSum[];
}

/** SQLite adds past the largest exact number of JavaScript, and what it then gives back is refused by the page's shape. */
const EXACT_MAX = sql.raw(String(Number.MAX_SAFE_INTEGER));

export class DiskUseStore {
	constructor(private readonly db: Db) {}

	/** One transaction: the sums are added, and the raw counters they were counted up to replace the ones before. */
	flush(changes: Changes, dayLength: (day: DiskDayKey) => number): void {
		this.db.transaction((tx) => {
			for (const row of changes.apps)
				tx.insert(diskAppDay)
					.values({
						box: row.box,
						day: row.day,
						appKind: row.kind,
						app: row.app,
						part: row.part,
						readBytes: row.read,
						writeBytes: row.write,
					})
					.onConflictDoUpdate({
						target: [
							diskAppDay.box,
							diskAppDay.day,
							diskAppDay.appKind,
							diskAppDay.app,
							diskAppDay.part,
						],
						set: {
							readBytes: sql`min(${diskAppDay.readBytes} + ${row.read}, ${EXACT_MAX})`,
							writeBytes: sql`min(${diskAppDay.writeBytes} + ${row.write}, ${EXACT_MAX})`,
						},
					})
					.run();
			for (const row of changes.days) {
				const length = dayLength(row.day);
				tx.insert(diskDriveDay)
					.values({
						box: row.box,
						drive: row.drive,
						day: row.day,
						readBytes: row.read,
						writeBytes: row.write,
						coveredMs: Math.min(row.coveredMs, length),
					})
					.onConflictDoUpdate({
						target: [diskDriveDay.box, diskDriveDay.drive, diskDriveDay.day],
						set: {
							readBytes: sql`min(${diskDriveDay.readBytes} + ${row.read}, ${EXACT_MAX})`,
							writeBytes: sql`min(${diskDriveDay.writeBytes} + ${row.write}, ${EXACT_MAX})`,
							// a clock that was set back covers the same hours twice
							coveredMs: sql`min(${diskDriveDay.coveredMs} + ${row.coveredMs}, ${length})`,
						},
					})
					.run();
			}
			for (const row of changes.drives)
				tx.insert(diskDrive)
					.values({
						box: row.box,
						drive: row.drive,
						driveId: row.driveId,
						ownBytes: row.bytes,
						countedSince: row.since,
						seenAt: row.seenAt,
					})
					.onConflictDoUpdate({
						target: [diskDrive.box, diskDrive.drive],
						set: {
							driveId: row.driveId,
							ownBytes: sql`min(${diskDrive.ownBytes} + ${row.bytes}, ${EXACT_MAX})`,
							countedSince: sql`coalesce(${diskDrive.countedSince}, ${row.since})`,
							seenAt: row.seenAt,
						},
					})
					.run();
			for (const row of changes.states)
				tx.insert(diskCountState)
					.values(row)
					.onConflictDoUpdate({ target: diskCountState.box, set: row })
					.run();
		});
	}

	state(box: string): CountStateRow | null {
		return (
			this.db
				.select()
				.from(diskCountState)
				.where(eq(diskCountState.box, box))
				.get() ?? null
		);
	}

	/** Every box that has a state or a drive here. */
	boxes(): string[] {
		const states = this.db
			.select({ box: diskCountState.box })
			.from(diskCountState)
			.all();
		const drives = this.db
			.selectDistinct({ box: diskDrive.box })
			.from(diskDrive)
			.all();
		return [...new Set([...states, ...drives].map((r) => r.box))];
	}

	/** The app rows of a box from `from` on. */
	apps(box: string, from: DiskDayKey): AppSum[] {
		return this.db
			.select()
			.from(diskAppDay)
			.where(and(eq(diskAppDay.box, box), gte(diskAppDay.day, from)))
			.all()
			.map((r) => ({
				box: r.box,
				day: r.day,
				kind: r.appKind as DiskAppKind,
				app: r.app,
				part: r.part,
				read: r.readBytes,
				write: r.writeBytes,
			}));
	}

	/** The days of a drive from `from` on. */
	days(box: string, drive: string, from: DiskDayKey): DaySum[] {
		return this.db
			.select()
			.from(diskDriveDay)
			.where(
				and(
					eq(diskDriveDay.box, box),
					eq(diskDriveDay.drive, drive),
					gte(diskDriveDay.day, from),
				),
			)
			.all()
			.map((r) => ({
				box,
				drive,
				day: r.day,
				read: r.readBytes,
				write: r.writeBytes,
				coveredMs: r.coveredMs,
			}));
	}

	drive(
		box: string,
		drive: string,
	): { ownBytes: number; countedSince: number | null } | null {
		return (
			this.db
				.select({
					ownBytes: diskDrive.ownBytes,
					countedSince: diskDrive.countedSince,
				})
				.from(diskDrive)
				.where(and(eq(diskDrive.box, box), eq(diskDrive.drive, drive)))
				.get() ?? null
		);
	}

	/** The oldest day with app rows of a box; null when there is none. */
	firstAppDay(box: string): DiskDayKey | null {
		const row = this.db
			.select({ day: diskAppDay.day })
			.from(diskAppDay)
			.where(eq(diskAppDay.box, box))
			.orderBy(diskAppDay.day)
			.limit(1)
			.get();
		return row?.day ?? null;
	}

	/** Whether anything of a box is stored for a day before `day`. */
	hasBefore(box: string, day: DiskDayKey): boolean {
		return [
			this.db
				.select({ day: diskDriveDay.day })
				.from(diskDriveDay)
				.where(and(eq(diskDriveDay.box, box), lt(diskDriveDay.day, day)))
				.limit(1)
				.get(),
			this.db
				.select({ day: diskAppDay.day })
				.from(diskAppDay)
				.where(and(eq(diskAppDay.box, box), lt(diskAppDay.day, day)))
				.limit(1)
				.get(),
		].some((row) => row !== undefined);
	}

	/** App and program rows older than `apps`, drive days older than `drives`, and drives not seen since `seenBefore`. */
	prune(cut: {
		apps: DiskDayKey;
		drives: DiskDayKey;
		seenBefore: number;
	}): void {
		this.db.transaction((tx) => {
			tx.delete(diskAppDay).where(lt(diskAppDay.day, cut.apps)).run();
			tx.delete(diskProgramDay).where(lt(diskProgramDay.day, cut.apps)).run();
			tx.delete(diskDriveDay).where(lt(diskDriveDay.day, cut.drives)).run();
			tx.delete(diskDrive).where(lt(diskDrive.seenAt, cut.seenBefore)).run();
		});
	}

	/** A box that was removed: its rows go. */
	forgetBox(box: string): void {
		this.db.transaction((tx) => {
			tx.delete(diskAppDay).where(eq(diskAppDay.box, box)).run();
			tx.delete(diskDriveDay).where(eq(diskDriveDay.box, box)).run();
			tx.delete(diskDrive).where(eq(diskDrive.box, box)).run();
			tx.delete(diskCountState).where(eq(diskCountState.box, box)).run();
		});
	}
}

import { createHash } from "node:crypto";
import type { DriveDay, DriveKey } from "@neo/shared";

// What the counting of disk use and the drive health share. Days are `bucketKeys(ms, hostZone()).day` (backups/time.ts).

/** The name of a drive of a box in tables, addresses and Home items: no serial number is in it. */
export const driveKey = (box: string, driveId: string): DriveKey =>
	createHash("sha256")
		.update(box + driveId)
		.digest("hex")
		.slice(0, 16);

/** What the drive health asks of the counting. All numbers include what is not flushed yet. */
export interface DriveCounts {
	/** The last `days` local days of a drive, oldest first, today last; a day that was not counted has `writtenBytes: null`. */
	driveDays(box: string, key: DriveKey, days: number): DriveDay[];
	/** neod's own count of what was written to the drive, and since when (null: not yet). */
	ownCount(
		box: string,
		key: DriveKey,
	): { bytes: number; countedSince: number | null };
	/** The average written per full day among the last `days` days before today. */
	rate(
		box: string,
		key: DriveKey,
		days: number,
	): { fullDays: number; bytesPerDay: number | null };
	/** Called when the drives of a box are others than at the look before. Returns how to stop listening. */
	onDisks(listener: (box: string) => void): () => void;
}

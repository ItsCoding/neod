import { z } from "zod";
import type { RetentionPolicy } from "./backups.js";

// A note on a single backup and how long it stays (shared by the server, which cleans up, and the dialogs, which say it).

export const BACKUP_NOTE_MAX = 120;

/** One line of plain text. Shown as text, never as markup. */
export const BackupNoteText = z
	.string()
	.max(BACKUP_NOTE_MAX)
	.regex(/^[^\p{Cc}\u2028\u2029]*$/u, "A note is one line of plain text");

/**
 * How long one backup stays. `auto` is the default of its trigger: a scheduled backup goes by the schedule's rule; one you
 * started stays as long as the oldest scheduled backups; the copy made before an update stays until a later update replaces it.
 */
export const BackupKeep = z.enum(["auto", "7d", "30d", "90d", "forever"]);
export type BackupKeep = z.infer<typeof BackupKeep>;

export const BACKUP_KEEP_DAYS: Partial<Record<BackupKeep, number>> = {
	"7d": 7,
	"30d": 30,
	"90d": 90,
};

/** The longest span a rule covers: how long a backup you started stays by default. All zero: nothing. */
export function longestSpan(policy: RetentionPolicy): {
	unit: "months" | "weeks" | "days";
	count: number;
} {
	const spans = [
		{ unit: "months" as const, count: policy.monthly, days: 30 },
		{ unit: "weeks" as const, count: policy.weekly, days: 7 },
		{ unit: "days" as const, count: policy.daily, days: 1 },
	].sort((a, b) => b.count * b.days - a.count * a.days);
	const longest = spans[0] as (typeof spans)[number];
	return { unit: longest.unit, count: longest.count };
}

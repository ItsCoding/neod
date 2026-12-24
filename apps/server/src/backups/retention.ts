// Grandfather-father-son retention (4.3b). Written for neod.
import {
	BACKUP_KEEP_DAYS,
	type BackupKeep,
	type BackupRunTrigger,
	longestSpan,
	type RetentionPolicy,
} from "@neo/shared";
import { bucketKeys, zonedParts, zonedToUtc } from "./time.js";

const DAY_MS = 86_400_000;

/**
 * Which backups to keep: the newest backup of each of the last `daily` days, `weekly` weeks (Monday to Sunday) and
 * `monthly` months that have a backup, in the host's time zone. The newest backup is always kept, whatever the policy
 * says, so a prune never leaves a machine without its last good backup. `keepOldest` is restic's habit (0.18): the oldest
 * backup stays while one of the three still has a place free.
 */
export function selectToKeep(
	backups: { id: string; createdAt: number }[],
	policy: RetentionPolicy,
	zone: string,
	opts: { keepOldest?: boolean } = {},
): Set<string> {
	const keep = new Set<string>();
	const sorted = [...backups].sort(
		(a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
	);
	const newest = sorted[0];
	if (!newest) return keep;
	keep.add(newest.id);
	const seen = {
		day: new Set<string>(),
		week: new Set<string>(),
		month: new Set<string>(),
	};
	const limit = {
		day: policy.daily,
		week: policy.weekly,
		month: policy.monthly,
	};
	for (const [index, backup] of sorted.entries()) {
		const keys = bucketKeys(backup.createdAt, zone);
		const oldest = opts.keepOldest === true && index === sorted.length - 1;
		for (const kind of ["day", "week", "month"] as const) {
			const key = keys[kind];
			if (seen[kind].size >= limit[kind]) continue;
			if (seen[kind].has(key) && !oldest) continue;
			seen[kind].add(key);
			keep.add(backup.id);
		}
	}
	return keep;
}

// ---- the clean-up of every kind ----

/** One backup as the clean-up sees it, whatever the kind. */
export interface CleanupEntry {
	/** What is forgotten: a snapshot id, or a machine's row id. */
	id: string;
	at: number;
	/** Who started it; null: its row does not say (an older row), which counts as started by the owner. */
	trigger: BackupRunTrigger | null;
	/** A row knows it. One that no row knows is never removed and takes no place. */
	known: boolean;
	state: "good" | "failed" | "running";
	/** The owner's own choice for this backup; `auto`: none. */
	keep: BackupKeep;
	/** A copy an older version made before an automatic update: recorded as the owner's, thinned as that version did. */
	todaysRule?: boolean;
}

export interface CleanupRule {
	policy: RetentionPolicy;
	/** The server's zone: what a day, a week and a month are. */
	zone: string;
	now: number;
	/** Backups from before this moment were made under the old rule: what that rule would still keep, stays. */
	since: number;
	/** The old rule of this kind: the zone it counted days in, and whether it kept the oldest (restic did). */
	before: { zone: string; keepOldest: boolean };
}

/** `count` calendar months after `at`, at the same wall-clock time (the last day of a shorter month). */
function addMonths(at: number, count: number, zone: string): number {
	const p = zonedParts(at, zone);
	const month = p.mo - 1 + count;
	const y = p.y + Math.floor(month / 12);
	const mo = (month % 12) + 1;
	const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
	return zonedToUtc(y, mo, Math.min(p.d, days), p.h, p.mi, zone);
}

/**
 * When a backup goes, when the schedule's rule does not decide it: `forever`, a time (the owner's own choice, or for one the
 * owner started the longest span of the rule), or null (the rule decides; a copy before an update waits for the next one).
 */
export function keptUntil(
	entry: Pick<CleanupEntry, "at" | "trigger" | "keep">,
	policy: RetentionPolicy,
	zone: string,
): number | "forever" | null {
	if (entry.keep === "forever") return "forever";
	const days = BACKUP_KEEP_DAYS[entry.keep];
	if (days !== undefined) return entry.at + days * DAY_MS;
	if (entry.trigger === "scheduled" || entry.trigger === "pre-update")
		return null;
	const span = longestSpan(policy);
	if (span.unit === "months") return addMonths(entry.at, span.count, zone);
	return entry.at + span.count * (span.unit === "weeks" ? 7 : 1) * DAY_MS;
}

/**
 * The one place that picks what a clean-up removes, for every kind of backup; the caller forgets exactly these ids.
 *
 * - The schedule's rule looks at scheduled backups only: one the owner started never takes a place in it.
 * - A backup the owner started, or one with a time of its own, goes when that time is over, never to make room.
 * - The newest backup, the newest good one and the newest good scheduled one always stay.
 * - A backup no row knows, one that is still running and the copy before an update stay.
 * - A copy an older version made before an update is left to the old rule alone.
 * - A backup from before this rule, or whose row does not say who started it, stays while the old rule would keep it.
 */
export function planCleanup(
	entries: readonly CleanupEntry[],
	rule: CleanupRule,
): string[] {
	const { policy, zone, now } = rule;
	const slot = (e: CleanupEntry) => ({ id: e.id, createdAt: e.at });
	// the copy before an update takes part in nothing: a later update removes it
	const series = entries.filter((e) => e.trigger !== "pre-update");
	const good = series.filter((e) => e.state === "good");
	const scheduled = series.filter(
		(e) => e.known && e.trigger === "scheduled" && e.keep === "auto",
	);
	const keep = new Set<string>();
	const newestOf = (list: CleanupEntry[]) =>
		selectToKeep(list.map(slot), { daily: 0, weekly: 0, monthly: 0 }, zone);
	const opts = { keepOldest: rule.before.keepOldest };
	for (const set of [
		newestOf(series),
		newestOf(good),
		newestOf(good.filter((e) => e.trigger === "scheduled")),
		selectToKeep(scheduled.map(slot), policy, zone, opts),
		// a run that failed never takes the place of a good one
		selectToKeep(
			scheduled.filter((e) => e.state === "good").map(slot),
			policy,
			zone,
			opts,
		),
	])
		for (const id of set) keep.add(id);
	const old = selectToKeep(series.map(slot), policy, rule.before.zone, opts);

	const drop: string[] = [];
	for (const entry of entries) {
		if (!entry.known || entry.state === "running" || keep.has(entry.id))
			continue;
		if (entry.todaysRule && entry.keep === "auto") {
			if (!old.has(entry.id)) drop.push(entry.id);
			continue;
		}
		const until = keptUntil(entry, policy, zone);
		if (until === "forever") continue;
		if (until !== null && now < until) continue;
		// the copy before an update with no time of its own: a later update's copy replaces it
		if (until === null && entry.trigger === "pre-update") continue;
		if (
			entry.keep === "auto" &&
			(entry.at < rule.since || entry.trigger === null) &&
			old.has(entry.id)
		)
			continue;
		drop.push(entry.id);
	}
	return drop;
}

// Grandfather-father-son retention (4.3b). Written for neod.
import type { RetentionPolicy } from "@neo/shared";
import { bucketKeys } from "./time.js";

/**
 * Which backups to keep: the newest backup of each of the last `daily` days, `weekly` weeks (Monday to Sunday) and
 * `monthly` months that have a backup, in the host's time zone. The newest backup is always kept, whatever the policy
 * says, so a prune never leaves a machine without its last good backup.
 */
export function selectToKeep(
	backups: { id: string; createdAt: number }[],
	policy: RetentionPolicy,
	zone: string,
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
	for (const backup of sorted) {
		const keys = bucketKeys(backup.createdAt, zone);
		for (const kind of ["day", "week", "month"] as const) {
			const key = keys[kind];
			if (seen[kind].has(key) || seen[kind].size >= limit[kind]) continue;
			seen[kind].add(key);
			keep.add(backup.id);
		}
	}
	return keep;
}

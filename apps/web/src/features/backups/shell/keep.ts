import {
	BACKUP_KEEP_DAYS,
	type BackupKeep,
	type BackupRunTrigger,
	type BackupRunView,
	longestSpan,
	type RetentionPolicy,
} from "@neo/shared";

// The words of a backup's note and of how long it stays.

/** "about 6 months": how long a backup you started stays by default; null: the rule keeps only the newest. */
export function spanWords(retention: RetentionPolicy): string | null {
	const { unit, count } = longestSpan(retention);
	if (count === 0) return null;
	return `about ${count} ${count === 1 ? unit.slice(0, -1) : unit}`;
}

/** The choices of "Keep this backup", with the default of what started it first. */
export function keepOptions(
	trigger: BackupRunTrigger,
	retention: RetentionPolicy,
): { value: BackupKeep; label: string }[] {
	const span = spanWords(retention);
	const auto =
		trigger === "scheduled"
			? "By the schedule's rule"
			: trigger === "pre-update"
				? "Until a later update replaces it"
				: `As long as the oldest scheduled backups (${span ?? "until the next one"})`;
	return [
		{ value: "auto", label: auto },
		{ value: "7d", label: "7 days" },
		{ value: "30d", label: "30 days" },
		{ value: "90d", label: "90 days" },
		{ value: "forever", label: "Until I delete it" },
	];
}

const DAY_MS = 86_400_000;

/** How long after `at` the longest span of the rule is over. */
function spanEnd(at: number, retention: RetentionPolicy): number {
	const { unit, count } = longestSpan(retention);
	if (unit !== "months")
		return at + count * (unit === "weeks" ? 7 : 1) * DAY_MS;
	const end = new Date(at);
	end.setMonth(end.getMonth() + count);
	return end.getTime();
}

/**
 * Whether a choice makes a backup go soon: `goes` with the next clean-up (its days are over), `may` (the rule decides, and
 * may have no place or time left for it), null: neither.
 */
export function goesSoon(
	choice: BackupKeep,
	run: Pick<BackupRunView, "startedAt" | "trigger" | "keep" | "stays">,
	retention: RetentionPolicy,
	now: number,
): "goes" | "may" | null {
	// no clean-up gets to this one
	if (run.stays) return null;
	const days = BACKUP_KEEP_DAYS[choice];
	if (days !== undefined)
		return run.startedAt + days * DAY_MS <= now ? "goes" : null;
	// back to "until a later update replaces it": no backup's clean-up removes such a copy
	if (choice !== "auto" || run.trigger === "pre-update") return null;
	if (run.trigger === "manual")
		return spanEnd(run.startedAt, retention) <= now ? "may" : null;
	// back to the rule from a time of its own: the rule may have no place for it
	return run.keep === undefined ? null : "may";
}

/** What a backup's row says about how long it stays, when that is not the normal rule. */
export function keptWords(
	run: Pick<BackupRunView, "keptUntil">,
	now: number,
	timeZone: string | undefined,
): string | null {
	const until = run.keptUntil;
	if (until === undefined) return null;
	if (until === "forever") return "Kept until you delete it";
	if (until <= now) return "Goes with the next backup";
	const year = (at: number) =>
		new Intl.DateTimeFormat("en-GB", { year: "numeric", timeZone }).format(at);
	const date = new Intl.DateTimeFormat("en-GB", {
		day: "numeric",
		month: "short",
		...(year(until) === year(now) ? {} : { year: "numeric" as const }),
		timeZone,
	}).format(until);
	return `Goes on ${date}`;
}

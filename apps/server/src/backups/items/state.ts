import {
	type BackupItemState,
	type BackupRunResult,
	OVERDUE_GRACE_MS,
	STRIP_DAYS,
	type StripCell,
	type Weekday,
} from "@neo/shared";
import {
	lastPlanned,
	nextPlanned,
	weekdayOf,
	zonedParts,
	zonedToUtc,
} from "../time.js";

// The one state rule and the one strip for every kind of item (spec section 8 item 1). Counts, the sidebar dots, the list, the
// attention and the strip all come from these functions, so they cannot disagree.

/** The part of a run the rule needs. Only backup runs count (a restore or a check is not a backup). */
export interface StateRun {
	startedAt: number;
	result: BackupRunResult;
}

export interface StateInput {
	now: number;
	zone: string;
	/** Backups are switched on. */
	enabled: boolean;
	/** The plan that applies (the item's own or its group's defaults); null: nothing is planned. */
	plan: { at: string; days: Weekday[] } | null;
	/** When the schedule was last saved: a planned time before it waits for the next one. */
	planSavedAt: number | null;
	/** The backup runs of the item (any order). Must reach back over the strip's 28 days; `everSucceeded` covers older ones. */
	runs: StateRun[];
	/** A successful backup exists, however old (the runs above may not reach back that far). */
	everSucceeded: boolean;
	/** A part that is switched on (a bind mount turned on since) is not in the newest backup: the item is not complete. */
	incomplete?: boolean;
	/** A cloud account the owner has to sign in to again: nothing runs until then. */
	signIn?: boolean;
}

const FAILED: ReadonlySet<BackupRunResult> = new Set(["failed", "interrupted"]);

/**
 * never = no successful backup; off = backups are switched off (and some exist); failed = the newest finished run failed;
 * overdue = the last planned time is more than 2 hours ago, no run has started since and none is running; incomplete = not late, but a
 * part that is switched on is not in the newest backup; else protected.
 * An enabled item whose only runs failed is `failed` (it was tried), a switched-off item without a success is `never`.
 */
export function deriveState(input: StateInput): {
	state: BackupItemState;
	running: boolean;
} {
	const running = input.runs.some((r) => r.result === "running");
	const hasSuccess =
		input.everSucceeded || input.runs.some((r) => r.result === "succeeded");
	if (!input.enabled) return { state: hasSuccess ? "off" : "never", running };
	// says more than "failed", and it is what the owner can act on
	if (input.signIn && !running) return { state: "signin", running };
	const finished = input.runs
		.filter((r) => r.result !== "running")
		.sort((a, b) => b.startedAt - a.startedAt)[0];
	if (finished && FAILED.has(finished.result))
		return { state: "failed", running };
	if (!hasSuccess) return { state: "never", running };
	if (!running && isOverdue(input)) return { state: "overdue", running };
	// a run that is not late, but a part that is switched on is not in the newest backup yet: its own word, no reminder
	if (!running && input.incomplete) return { state: "incomplete", running };
	return { state: "protected", running };
}

/** The last planned time is over the grace ago and no run started at or after it (nor since the schedule was saved). */
function isOverdue(input: StateInput): boolean {
	if (!input.plan) return false;
	const planned = lastPlanned(
		input.now,
		input.plan.at,
		input.plan.days,
		input.zone,
	);
	if (planned === null || input.now - planned <= OVERDUE_GRACE_MS) return false;
	const newestStart = Math.max(0, ...input.runs.map((r) => r.startedAt));
	return planned > Math.max(input.planSavedAt ?? 0, newestStart);
}

/** The next planned time of an enabled item with a plan, else null. */
export function deriveNextRun(input: {
	now: number;
	zone: string;
	enabled: boolean;
	plan: { at: string; days: Weekday[] } | null;
}): number | null {
	if (!input.enabled || !input.plan) return null;
	return nextPlanned(input.now, input.plan.at, input.plan.days, input.zone);
}

const addDays = (
	p: { y: number; mo: number; d: number },
	days: number,
): { y: number; mo: number; d: number } => {
	const t = new Date(Date.UTC(p.y, p.mo - 1, p.d) + days * 86_400_000);
	return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
};

/** The instant a strip starts at: the first moment of the day 27 days before today, in the host zone. */
export function stripStart(now: number, zone: string): number {
	const today = zonedParts(now, zone);
	const first = addDays(today, -(STRIP_DAYS - 1));
	return zonedToUtc(first.y, first.mo, first.d, 0, 0, zone);
}

/**
 * The last 28 days of an item, oldest first, one cell per day of the host zone:
 * running (a run started that day is running), done (a successful run started that day), failed (a failed one did), skipped (a
 * time was planned, its grace is over and nothing ran that day), none (not planned and nothing ran).
 */
export function deriveStrip(input: StateInput): StripCell[] {
	const today = zonedParts(input.now, input.zone);
	const cells: StripCell[] = [];
	const [hh, mm] = input.plan
		? (input.plan.at.split(":").map(Number) as [number, number])
		: [0, 0];
	for (let i = STRIP_DAYS - 1; i >= 0; i--) {
		const day = addDays(today, -i);
		const from = zonedToUtc(day.y, day.mo, day.d, 0, 0, input.zone);
		const next = addDays(day, 1);
		const to = zonedToUtc(next.y, next.mo, next.d, 0, 0, input.zone);
		const that = input.runs.filter(
			(r) => r.startedAt >= from && r.startedAt < to,
		);
		if (that.some((r) => r.result === "running")) {
			cells.push("running");
			continue;
		}
		if (that.some((r) => r.result === "succeeded")) {
			cells.push("done");
			continue;
		}
		if (that.some((r) => FAILED.has(r.result))) {
			cells.push("failed");
			continue;
		}
		if (that.length > 0) {
			// only skipped runs: the day was planned and nothing came of it
			cells.push("skipped");
			continue;
		}
		let planned = false;
		if (input.enabled && input.plan) {
			const days = input.plan.days;
			if (days.length === 0 || days.includes(weekdayOf(day.y, day.mo, day.d))) {
				const at = zonedToUtc(day.y, day.mo, day.d, hh, mm, input.zone);
				planned =
					at >= (input.planSavedAt ?? 0) && input.now - at > OVERDUE_GRACE_MS;
			}
		}
		cells.push(planned ? "skipped" : "none");
	}
	return cells;
}

/** `counts` of a list of states, with every state present. */
export function countStates(
	states: readonly BackupItemState[],
): Record<BackupItemState, number> {
	const counts: Record<BackupItemState, number> = {
		protected: 0,
		incomplete: 0,
		overdue: 0,
		failed: 0,
		never: 0,
		off: 0,
		signin: 0,
	};
	for (const s of states) counts[s] += 1;
	return counts;
}

// Days, weeks and cost of the timeline and usage. Pure. A day is the caller's: the browser counts in its own time zone.

const HOUR = 3_600_000;

const isoDay = (date: Date) =>
	`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** The day an instant belongs to, as `YYYY-MM-DD`, when a day ends at `dayEndsHour` of the local clock. */
export function dayOf(at: number, dayEndsHour: number): string {
	const date = new Date(at);
	if (date.getHours() < dayEndsHour) date.setTime(at - dayEndsHour * HOUR);
	return isoDay(date);
}

/** The first day of the week `day` is in; `startsOn` 0: Sunday, 1: Monday. */
export function weekStartOf(day: string, startsOn: 0 | 1): string {
	const date = new Date(`${day}T12:00:00`);
	date.setDate(date.getDate() - ((date.getDay() - startsOn + 7) % 7));
	return isoDay(date);
}

/**
 * What each row added to its session's cost. Claude Code gives the whole session's cost so far; it starts again at 0 when a
 * session is resumed. The answer is in the order of `rows`; all rows of a session have to be there.
 */
export function costSteps(
	rows: { session: string; at: number; costTotal: number | null }[],
): number[] {
	const steps = rows.map(() => 0);
	const before = new Map<string, number>();
	const order = rows
		.map((_, i) => i)
		.sort((a, b) => {
			const x = rows[a] as (typeof rows)[number];
			const y = rows[b] as (typeof rows)[number];
			return x.at - y.at || (x.costTotal ?? 0) - (y.costTotal ?? 0);
		});
	for (const i of order) {
		const { session, costTotal } = rows[i] as (typeof rows)[number];
		if (costTotal === null) continue;
		const last = before.get(session) ?? 0;
		steps[i] = costTotal >= last ? costTotal - last : costTotal;
		before.set(session, costTotal);
	}
	return steps;
}

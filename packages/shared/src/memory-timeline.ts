// Days and weeks of the timeline and usage. Pure. A day is the caller's: the browser counts in its own time zone.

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

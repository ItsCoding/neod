/**
 * Where the keyboard goes back to in a calendar: the entry as it is drawn, else its day, else the day the arrows start
 * from. Null when no calendar is drawn there.
 */
export function calendarPlace(
	root: HTMLElement | null | undefined,
	entry: string | undefined,
	day?: string,
): HTMLElement | null {
	const calendar = root?.matches(".db-cal")
		? root
		: root?.querySelector<HTMLElement>(".db-cal");
	if (!calendar) return null;
	const find = (selector: string) =>
		calendar.querySelector<HTMLElement>(selector);
	return (
		(entry
			? find(`[data-card="${entry}"], [data-cal-line="${entry}"]`)
			: null) ??
		(day ? find(`[data-cal-day="${day}"]`) : null) ??
		find('[data-cal-day][tabindex="0"]')
	);
}

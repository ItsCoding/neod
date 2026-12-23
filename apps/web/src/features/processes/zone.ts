/** What an instant is on the host's clock. Without a time zone, the browser's. */

const formats = new Map<string | undefined, Intl.DateTimeFormat>();

export function zoneParts(
	at: number,
	timeZone?: string,
): {
	/** Day of the month. */
	day: number;
	/** Minutes since midnight. */
	minutes: number;
	/** How far the zone's clock is ahead of UTC. */
	offsetMs: number;
} {
	let format = formats.get(timeZone);
	if (!format) {
		// a fixed locale: these are read back as numbers, never shown
		format = new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
		});
		formats.set(timeZone, format);
	}
	const whole = Math.floor(at / 60_000) * 60_000;
	const part: Record<string, number> = {};
	for (const p of format.formatToParts(whole)) part[p.type] = Number(p.value);
	const { year = 0, month = 1, day = 1, hour = 0, minute = 0 } = part;
	return {
		day,
		minutes: hour * 60 + minute,
		offsetMs: Date.UTC(year, month - 1, day, hour, minute) - whole,
	};
}

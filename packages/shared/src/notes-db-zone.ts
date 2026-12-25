// A day and a time of day in a time zone, and the instant they stand for: the one place that turns one into the other.
// Days and times of a database are those of the server, whatever zone the device that shows them is in. Pure.

const DAY = 86_400_000;
const MINUTE = 60_000;
/** Every offset of a time zone, and every change of one, falls on a quarter of an hour. */
const QUARTER = 900_000;

const readers = new Map<string, (at: number) => number>();

/** How far a zone's clock is ahead of UTC at an instant. An unknown zone counts as UTC. */
export function zoneOffset(timeZone: string): (at: number) => number {
	let reader = readers.get(timeZone);
	if (!reader) {
		reader = offsetReader(timeZone);
		// A handful of zones are asked for; a caller that sends nonsense does not fill the memory.
		if (readers.size >= 8) readers.clear();
		readers.set(timeZone, reader);
	}
	return reader;
}

function offsetReader(timeZone: string): (at: number) => number {
	const format = (zone: string) =>
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			calendar: "gregory",
			hourCycle: "h23",
			era: "short",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
		});
	let formatter: Intl.DateTimeFormat;
	try {
		formatter = format(timeZone);
	} catch {
		formatter = format("UTC");
	}
	// Asking Intl for 10,000 instants is slow; the offset is the same for a quarter of an hour.
	const offsets = new Map<number, number>();
	return (at) => {
		const quarter = Math.floor(at / QUARTER);
		let offset = offsets.get(quarter);
		if (offset === undefined) {
			const start = quarter * QUARTER;
			const part: Record<string, string> = {};
			for (const { type, value } of formatter.formatToParts(start))
				part[type] = value;
			const year = Number(part.year);
			const wall = new Date(0);
			wall.setUTCFullYear(
				part.era === "BC" ? 1 - year : year,
				Number(part.month) - 1,
				Number(part.day),
			);
			wall.setUTCHours(Number(part.hour), Number(part.minute), 0, 0);
			offset = wall.getTime() - start;
			if (offsets.size >= 50_000) offsets.clear();
			offsets.set(quarter, offset);
		}
		return offset;
	};
}

/** The number of the calendar day (from 1970-01-01) an instant is on in a time zone. */
export function dayCounter(timeZone: string): (at: number) => number {
	const offset = zoneOffset(timeZone);
	return (at) => Math.floor((at + offset(at)) / DAY);
}

/** What the clock and the calendar of a zone show at an instant, written as if it were UTC. */
const wallOf = (at: number, timeZone: string): string =>
	new Date(at + zoneOffset(timeZone)(at)).toISOString();

/** The day an instant is on in a time zone. */
export const dayOfInstant = (at: number, timeZone: string): string =>
	wallOf(at, timeZone).slice(0, 10);

/** "09:05", as a time field wants it. */
export const timeOfInstant = (at: number, timeZone: string): string =>
	wallOf(at, timeZone).slice(11, 16);

/**
 * The instant at which a zone shows this day and time. A time that is there twice (summer time ends) is the first of the
 * two; one that is never there (it begins) counts as that much later.
 */
export function instantOf(day: string, time: string, timeZone: string): number {
	const offset = zoneOffset(timeZone);
	const wall = Date.parse(`${day}T${time}:00Z`);
	const before = offset(wall - DAY);
	const found = [wall - before, wall - offset(wall + DAY)].filter(
		(at) => at + offset(at) === wall,
	);
	return found.length ? Math.min(...found) : wall - before;
}

/** An instant as text with the clock of a zone and its offset: "2027-01-15T09:00:00.000+01:00". */
export function isoInZone(at: number, timeZone: string): string {
	const offset = Math.round(zoneOffset(timeZone)(at) / MINUTE);
	const wall = new Date(at + offset * MINUTE).toISOString().slice(0, -1);
	if (offset === 0) return `${wall}Z`;
	const two = (n: number) => String(n).padStart(2, "0");
	const size = Math.abs(offset);
	return `${wall}${offset < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}

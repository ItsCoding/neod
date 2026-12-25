// The days a calendar shows and where each entry stands in them. Days are text ("2026-12-24"), counted in UTC so that the
// zone of the device has no say; which day an instant is on is the server's. Pure.
import {
	addDays,
	type DbColumn,
	type DbDateValue,
	type DbEntry,
	type DbSchema,
	type DbSort,
	type DbView,
	dayOfInstant,
	instantOf,
	queryEntries,
	timeOfInstant,
} from "@neo/shared";

export type Period = "month" | "week";

const DAY = 86_400_000;
const at = (day: string) => Date.parse(`${day}T12:00:00Z`);

export const daysBetween = (from: string, to: string): number =>
	Math.round((at(to) - at(from)) / DAY);

/** Monday is 1, Sunday 7. */
const weekdayOf = (day: string): number => new Date(at(day)).getUTCDay() || 7;

type WeekInfo = { firstDay?: number };

/** The first day of the week in a language: Monday is 1, Sunday 7. */
export function firstDayOfWeek(language: string): number {
	try {
		const locale = new Intl.Locale(language) as Intl.Locale & {
			getWeekInfo?(): WeekInfo;
			weekInfo?: WeekInfo;
		};
		// A language without a region says nothing about weeks: the one it is usually spoken in does.
		const full = locale.maximize() as typeof locale;
		return (full.getWeekInfo?.() ?? full.weekInfo)?.firstDay ?? 1;
	} catch {
		return 1;
	}
}

/** The column the view places by, or why there is none. */
export function calendarColumn(
	schema: DbSchema,
	view: DbView,
):
	| { column: DbColumn; problem?: undefined }
	| { column?: undefined; problem: "none" | "gone" | "type" } {
	if (!view.dateBy) return { problem: "none" };
	const column = schema.columns.find((c) => c.id === view.dateBy);
	if (!column) return { problem: "gone" };
	if (column.type !== "date") return { problem: "type" };
	return { column };
}

export type Range = { from: string; to: string; weeks: string[][] };

export function rangeOf(
	anchor: string,
	period: Period,
	firstDay: number,
): Range {
	const weekStart = (day: string) =>
		addDays(day, -((weekdayOf(day) - firstDay + 7) % 7));
	const first = period === "week" ? anchor : `${anchor.slice(0, 7)}-01`;
	const last =
		period === "week" ? anchor : addDays(stepAnchor(anchor, "month", 1), -1);
	const from = weekStart(first);
	const to = addDays(weekStart(last), 6);
	const weeks: string[][] = [];
	for (let day = from; day <= to; day = addDays(day, 7))
		weeks.push(Array.from({ length: 7 }, (_, i) => addDays(day, i)));
	return { from, to, weeks };
}

/** A week on, or the first day of the month on. */
export function stepAnchor(anchor: string, period: Period, by: number): string {
	if (period === "week") return addDays(anchor, 7 * by);
	const [y = 0, m = 1] = anchor.split("-").map(Number);
	return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 10);
}

const words = (day: string, options: Intl.DateTimeFormatOptions) =>
	new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }).format(
		at(day),
	);

/** "Thursday 24 December" */
export const longDay = (day: string): string =>
	words(day, { weekday: "long", day: "numeric", month: "long" }).replace(
		",",
		"",
	);

/** "Mon" */
export const weekdayName = (day: string): string =>
	words(day, { weekday: "short" });

/** "24 Dec" */
export const shortDay = (day: string): string =>
	words(day, { day: "numeric", month: "short" });

export function periodTitle(
	anchor: string,
	period: Period,
	firstDay: number,
): string {
	const month = (day: string) => words(day, { month: "short" });
	const year = (day: string) => day.slice(0, 4);
	if (period === "month") return `${month(anchor)} ${year(anchor)}`;
	const { from, to } = rangeOf(anchor, period, firstDay);
	const end = `${Number(to.slice(8))} ${month(to)} ${year(to)}`;
	if (from.slice(0, 7) === to.slice(0, 7))
		return `${Number(from.slice(8))} – ${end}`;
	const start = `${Number(from.slice(8))} ${month(from)}`;
	return year(from) === year(to)
		? `${start} – ${end}`
		: `${start} ${year(from)} – ${end}`;
}

export const dateOf = (
	entry: DbEntry,
	column: string,
): DbDateValue | undefined => {
	const value = entry.values[column] as DbDateValue | undefined;
	return value &&
		typeof value === "object" &&
		typeof value.start === (value.time ? "number" : "string")
		? value
		: undefined;
};

/** The first day an entry is on, in the server's zone. */
export function firstDayOf(
	entry: DbEntry,
	column: string,
	timeZone: string,
): string | undefined {
	const start = dateOf(entry, column)?.start;
	return typeof start === "number" ? dayOfInstant(start, timeZone) : start;
}

export type Dated = {
	entry: DbEntry;
	/** The first and last day it is on. */
	first: string;
	last: string;
};

/**
 * The entries with a date, by their first day, the longer one first, then by time of day. A view's own order, where it
 * has one, takes the place of the last.
 */
export function calendarOrder(
	rows: readonly DbEntry[],
	column: string,
	timeZone: string,
	sorted?: { schema: DbSchema; sorts: readonly DbSort[] },
): Dated[] {
	const list = sorted?.sorts.length
		? queryEntries(
				sorted.schema,
				rows,
				{ sorts: [...sorted.sorts] },
				{ timeZone, now: 0 },
			)
		: rows;
	const found: (Dated & { time: number })[] = [];
	for (const entry of list) {
		const date = dateOf(entry, column);
		if (!date) continue;
		const day = (value: string | number) =>
			typeof value === "string" ? value : dayOfInstant(value, timeZone);
		found.push({
			entry,
			first: day(date.start),
			last: day(date.end ?? date.start),
			time: date.time ? Number(date.start) : -1,
		});
	}
	const bySort = !!sorted?.sorts.length;
	found.sort(
		(a, b) =>
			a.first.localeCompare(b.first) ||
			b.last.localeCompare(a.last) ||
			(bySort
				? 0
				: (a.time < 0 ? -1 : a.time) - (b.time < 0 ? -1 : b.time) ||
					(a.entry.sort < b.entry.sort
						? -1
						: a.entry.sort > b.entry.sort
							? 1
							: 0)),
	);
	return found;
}

export type Placed = {
	entry: DbEntry;
	/** Where it starts in the week, and over how many days. */
	col: number;
	span: number;
	lane: number;
	/** It began before the week, it goes on after it. */
	from: boolean;
	to: boolean;
};

/** Each entry of a week in the first line that is free over all its days. */
export function layoutWeek(
	week: readonly string[],
	items: readonly Dated[],
): Placed[] {
	const start = week[0] as string;
	const end = week[week.length - 1] as string;
	/** The days taken in each line, as bits. */
	const lanes: number[] = [];
	const placed: Placed[] = [];
	for (const { entry, first, last } of items) {
		if (last < start || first > end) continue;
		const col = first < start ? 0 : daysBetween(start, first);
		const until = last > end ? week.length - 1 : daysBetween(start, last);
		const bits = ((1 << (until - col + 1)) - 1) << col;
		let lane = lanes.findIndex((taken) => !(taken & bits));
		if (lane < 0) lane = lanes.length;
		lanes[lane] = (lanes[lane] ?? 0) | bits;
		placed.push({
			entry,
			col,
			span: until - col + 1,
			lane,
			from: first < start,
			to: last > end,
		});
	}
	return placed;
}

/** What fits in `lanes` lines; a day with more gives its last line to the number of the rest. */
export function cutLanes(
	placed: readonly Placed[],
	lanes: number,
	/** The days that need their last line for words of their own. */
	open: readonly boolean[] = [],
): { shown: Placed[]; more: number[] } {
	const covers = (p: Placed, col: number) =>
		col >= p.col && col < p.col + p.span;
	const full = Array.from({ length: 7 }, (_, col) =>
		open[col] ? true : placed.some((p) => covers(p, col) && p.lane >= lanes),
	);
	const more = [0, 0, 0, 0, 0, 0, 0];
	const shown = placed.filter((p) => {
		const fits =
			p.lane < lanes - 1 ||
			(p.lane === lanes - 1 && !full.some((is, col) => is && covers(p, col)));
		if (!fits)
			for (let col = p.col; col < p.col + p.span; col++)
				more[col] = (more[col] ?? 0) + 1;
		return fits;
	});
	return { shown, more };
}

/** The value moved by whole days: the time of day stays, also over a change of the clock. */
export function movedBy(
	date: DbDateValue,
	days: number,
	timeZone: string,
): DbDateValue {
	const move = (value: string | number): string | number =>
		typeof value === "string"
			? addDays(value, days)
			: instantOf(
					addDays(dayOfInstant(value, timeZone), days),
					timeOfInstant(value, timeZone),
					timeZone,
				) +
				(((value % 60_000) + 60_000) % 60_000);
	const start = move(date.start);
	const end = date.end === undefined ? undefined : move(date.end);
	// A time the clock skips can put the start past the end: the length stays then.
	const lost =
		date.end !== undefined &&
		end !== undefined &&
		date.end > date.start &&
		end <= start;
	const last = lost
		? Number(start) + (Number(date.end) - Number(date.start))
		: end;
	return {
		time: date.time,
		start,
		...(last === undefined ? {} : { end: last }),
	} as DbDateValue;
}

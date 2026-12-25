// What a calendar reads: the entries that touch the days shown, and the first of those without a date, so that they can
// be given one. Both are the store's entries, so that a change shows at once in either place.
import {
	type DbEntry,
	type DbSchema,
	dayOfInstant,
	type NotesDbEntriesInput,
	type NotesDbRange,
	type NotesDbRangeInput,
} from "@neo/shared";
import type { NotesDbApi } from "../api";
import {
	calendarColumn,
	firstDayOfWeek,
	type Period,
	rangeOf,
} from "./calendar-model";

/** neod gives at most this many entries of a range, and of those without a date. */
export const CALENDAR_LIMIT = 500;
export const UNDATED_LIMIT = 100;

export type CalendarAsk = {
	column: string;
	period: Period;
	/** A day of the month or week shown. */
	anchor: string;
	from: string;
	to: string;
};

export type CalendarRead = CalendarAsk & {
	/** There are more than neod gives. */
	more: boolean;
	/** How many dated entries it did give, and the last day of them. */
	given: number;
	until?: string;
	/** Without a date: in all, and those not read. */
	undated: number;
	unread: number;
};

export const periodOf = (schema: DbSchema, viewId: string | null): Period =>
	schema.views.find((v) => v.id === viewId)?.period === "week"
		? "week"
		: "month";

/** The days to read for a view; null when it is no calendar, or one without a column. */
export function calendarAsk(
	schema: DbSchema,
	viewId: string | null,
	anchor: string,
	own?: Period | null,
): CalendarAsk | null {
	const view = schema.views.find((v) => v.id === viewId);
	if (view?.kind !== "calendar") return null;
	const { column } = calendarColumn(schema, view);
	if (!column) return null;
	const period = own ?? periodOf(schema, viewId);
	const { from, to } = rangeOf(
		anchor,
		period,
		firstDayOfWeek(navigator.language),
	);
	return { column: column.id, period, anchor, from, to };
}

export async function readCalendar(
	api: NotesDbApi,
	input: NotesDbEntriesInput,
	ask: CalendarAsk,
) {
	const { id, view, extra, search, filter } = input;
	const found: NotesDbRange = await api.range({
		id,
		view,
		extra,
		search,
		filter,
		column: ask.column,
		from: ask.from,
		to: ask.to,
		without: UNDATED_LIMIT,
	} satisfies NotesDbRangeInput);
	const without = found.without ?? [];
	const entries: DbEntry[] = [...found.entries, ...without];
	const last = found.more ? found.entries.at(-1) : undefined;
	const start = last
		? (last.values[ask.column] as { start: string | number }).start
		: undefined;
	const calendar: CalendarRead = {
		...ask,
		more: found.more,
		given: found.entries.length,
		until:
			start === undefined
				? undefined
				: typeof start === "string"
					? start
					: dayOfInstant(start, found.timeZone),
		undated: found.undated,
		unread: found.undated - without.length,
	};
	return {
		rev: found.rev,
		entries,
		total: found.entries.length + found.undated,
		next: null,
		sums: {},
		day: found.day,
		now: found.now,
		timeZone: found.timeZone,
		calendar,
	};
}

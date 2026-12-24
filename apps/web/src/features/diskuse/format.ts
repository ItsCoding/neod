import {
	DISK_USE_RANGE_DAYS,
	type DiskUseView,
	formatWritten,
} from "@neo/shared";
import { dateText, whenText } from "@/features/disk/drives/health-format";

// The words of Activity > Disk use. neod counts from the day it was installed, so a range is only named by its length where
// the numbers reach back that far.

/** `2026-12-24` in the server's zone. */
const dayOf = (at: number, timeZone: string | undefined): string =>
	new Intl.DateTimeFormat("en-CA", {
		...(timeZone ? { timeZone } : {}),
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(at);

const timeOf = (at: number, timeZone: string | undefined): string =>
	new Intl.DateTimeFormat("en-GB", {
		...(timeZone ? { timeZone } : {}),
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(at);

/** "today at 11:20", "yesterday at 21:40", "21 Dec at 09:00". */
export const momentText = (at: number, timeZone: string | undefined): string =>
	whenText(at, timeZone).replace(/^on /, "");

/** "since 11:20" of a counter that began today, else "since 21 Dec". */
export function sinceWords(
	view: Pick<DiskUseView, "at">,
	since: number,
	timeZone: string | undefined,
): string {
	return dayOf(since, timeZone) === dayOf(view.at, timeZone)
		? `since ${timeOf(since, timeZone)}`
		: `since ${dateText(since, timeZone)}`;
}

/** The day `back` days of the calendar before `day`: a day with a change of the clock is not 24 hours long. */
function daysBefore(day: string, back: number): string {
	const [y = 0, m = 0, d = 0] = day.split("-").map(Number);
	return new Date(Date.UTC(y, m - 1, d - back)).toISOString().slice(0, 10);
}

/** What the sentence's numbers are of: "today", "in the last 7 days", or since when where neod has not counted that long. */
export function rangeWords(
	view: Pick<DiskUseView, "at" | "range" | "since">,
	timeZone: string | undefined,
): string {
	const days = DISK_USE_RANGE_DAYS[view.range];
	const first = daysBefore(dayOf(view.at, timeZone), days - 1);
	if (view.since !== null && dayOf(view.since, timeZone) >= first)
		return sinceWords(view, view.since, timeZone);
	return view.range === "today" ? "today" : `in the last ${days} days`;
}

/** "3 hours", "12 minutes". */
export function durationText(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "less than a minute";
	const [n, unit] =
		minutes < 60 ? [minutes, "minute"] : [Math.floor(minutes / 60), "hour"];
	return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** A number of the sentence: whole GB from 10 GB on. */
export const roundSize = (bytes: number): string =>
	formatWritten(bytes >= 10e9 ? Math.round(bytes / 1e9) * 1e9 : bytes);

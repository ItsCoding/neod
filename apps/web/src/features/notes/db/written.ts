// A reminder's day and time as the panel writes them: in the owner's form. What is sent (the reminder message) and what a
// search reads keep the fixed words of `@neo/shared`.

import { type DayAndTime, shortDay } from "@neo/shared";
import { formatClock, formatPlainDay } from "@/lib/format";

/** "Thu 31 Dec" */
export const writtenDay = (day: string): string =>
	formatPlainDay(
		day,
		{ weekday: "short", day: "numeric", month: "short" },
		() => shortDay(day),
	);

export const WRITTEN: DayAndTime = { day: writtenDay, time: formatClock };

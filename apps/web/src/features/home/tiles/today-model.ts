import {
	dayOfInstant,
	type NotesDbTodo,
	type NotesDbTodos,
	plainDay,
} from "@neo/shared";
import {
	formatDate,
	formatShortDate,
	formatTime,
	formatWeekday,
} from "@/lib/format";

export type TodoGroup = "overdue" | "today" | "week";

export const TODO_GROUPS: readonly { key: TodoGroup; label: string }[] = [
	{ key: "overdue", label: "Overdue" },
	{ key: "today", label: "Today" },
	{ key: "week", label: "Next 7 days" },
];

/**
 * When a to-do is due, in as few words as its group needs: the day of an overdue one (its time when that was today), the
 * time of one of today, the weekday of one of the next days. All in the server's zone; an end is when it is due.
 */
export function whenWords(
	item: NotesDbTodo,
	group: TodoGroup,
	{ day: today, timeZone }: Pick<NotesDbTodos, "day" | "timeZone">,
): string {
	const at = item.due.end ?? item.due.start;
	const time = typeof at === "number" ? formatTime(at, timeZone) : "";
	const day = typeof at === "number" ? dayOfInstant(at, timeZone) : at;
	if (day === today) return time;
	// A plain day, read and written in UTC: the zone of the device has no say.
	const noon = new Date(`${day}T12:00:00Z`);
	if (group === "week" && plainDay(day) - plainDay(today) < 7)
		return formatWeekday(noon, "UTC");
	return day.slice(0, 4) === today.slice(0, 4)
		? formatShortDate(noon, "UTC")
		: formatDate(noon, "UTC");
}

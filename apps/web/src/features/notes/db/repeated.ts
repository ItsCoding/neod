// What a tick of a repeating to-do made, in words.
import {
	type DbDateValue,
	dayOfInstant,
	type NotesDbRepeated,
	timeOfInstant,
} from "@neo/shared";
import { formatClock } from "@/lib/format";
import { writtenDay } from "./written";

const dueWords = (due: DbDateValue, timeZone: string): string => {
	const at = due.end ?? due.start;
	return typeof at === "number"
		? `${writtenDay(dayOfInstant(at, timeZone))}, ${formatClock(timeOfInstant(at, timeZone))}`
		: writtenDay(at);
};

/** "Next one: Thu 31 Dec, 18:00"; null when the change ticked nothing that repeats. */
export function repeatedWords(
	repeated: readonly NotesDbRepeated[] | undefined,
	timeZone: string,
): string | null {
	const first = repeated?.[0];
	if (!first) return null;
	const made = repeated.filter((r) => r.next).length;
	if (repeated.length > 1 && made === repeated.length)
		return `${made} next ones made.`;
	// What did not work is said before what did.
	const one = repeated.find((r) => !r.next) ?? first;
	if (one.next) return `Next one: ${dueWords(one.next.due, timeZone)}`;
	return one.why === "full"
		? "No next one: the list is full. Delete entries, then untick this one and tick it again."
		: "That was the last one.";
}

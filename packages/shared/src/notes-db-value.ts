import { PLAIN_TEXT } from "./desktop-prefs.js";
import { reminderValueText } from "./notes-db-reminder.js";
import {
	type DbColumn,
	type DbDateValue as DbDate,
	DbDateValue,
	DbFileRef,
	DbReminderValue,
	DbThingValue,
	isKnownColumnType,
	type JsonValue,
	linkHref,
	NOTES_DB_LIMITS,
	NotesDbId,
	structuredCopy,
} from "./notes-db-types.js";
import { isoInZone } from "./notes-db-zone.js";

// What a cell may hold, by the type of its column. Pure.

export type CheckedValue =
	/** `value` undefined: the cell is empty. */
	| { ok: true; value: JsonValue | undefined }
	| { ok: false; code: "gone" | "invalid"; message: string };

const bad = (message: string): CheckedValue => ({
	ok: false,
	code: "invalid",
	message,
});
const good = (value: JsonValue | undefined): CheckedValue => ({
	ok: true,
	value,
});

/** Control characters other than tab and the line ends. */
const CONTROL = /[^\P{Cc}\t\n\r]/u;

const isEmpty = (value: unknown): boolean =>
	value === null ||
	value === undefined ||
	value === "" ||
	value === false ||
	(Array.isArray(value) && value.length === 0);

/**
 * Checks a new value for a column and brings it into the one form it is stored in. `asWas` lets a choice that no longer
 * exists through, for an undo that puts back what was there.
 */
export function checkValue(
	column: DbColumn,
	value: unknown,
	asWas = false,
): CheckedValue {
	if (column.type === "status") return bad("A status is read only.");
	// A value of a later neod is not even emptied.
	if (!isKnownColumnType(column.type))
		return bad("This column needs a newer neod.");
	if (isEmpty(value)) return good(undefined);
	const options = new Set((column.options ?? []).map((o) => o.id));
	const option = (id: unknown): boolean =>
		NotesDbId.safeParse(id).success && (asWas || options.has(id as string));
	const noOption: CheckedValue = {
		ok: false,
		code: "gone",
		message: "This choice was deleted.",
	};
	switch (column.type) {
		case "text":
			if (typeof value !== "string") return bad("This needs a text.");
			if (value.length > NOTES_DB_LIMITS.textChars)
				return bad("At most 20,000 characters.");
			if (CONTROL.test(value)) return bad("Use plain characters only.");
			return good(value);
		case "number":
			return typeof value === "number" && Number.isFinite(value)
				? good(value === 0 ? 0 : value)
				: bad("This needs a number.");
		case "checkbox":
			return value === true ? good(true) : bad("This is ticked or not.");
		case "date": {
			const date = DbDateValue.safeParse(value);
			return date.success
				? good(structuredCopy(value) as JsonValue)
				: bad("This is not a date.");
		}
		case "choice":
			return option(value) ? good(value as string) : noOption;
		case "choices": {
			if (!Array.isArray(value) || value.length > NOTES_DB_LIMITS.options)
				return bad("This needs choices.");
			if (!value.every(option)) return noOption;
			return good([...new Set(value as string[])]);
		}
		case "link":
			if (
				typeof value !== "string" ||
				value.length > NOTES_DB_LIMITS.linkChars ||
				!PLAIN_TEXT.test(value)
			)
				return bad("This is not a link.");
			// A text with a scheme must be one of the three; words without one are kept as words.
			return /^\s*[a-z][a-z0-9+.-]*:(?!\d)/i.test(value) && !linkHref(value)
				? bad("Only http, https and mailto links.")
				: good(value);
		case "file": {
			if (!Array.isArray(value) || value.length > NOTES_DB_LIMITS.files)
				return bad("At most 20 files.");
			return value.every((f) => DbFileRef.safeParse(f).success)
				? good(structuredCopy(value) as JsonValue)
				: bad("This is not a file.");
		}
		case "page":
			return NotesDbId.safeParse(value).success
				? good(value as string)
				: bad("This is not a page.");
		case "thing": {
			const thing = DbThingValue.safeParse(value);
			if (!thing.success) return bad("This is not a thing of neod.");
			return asWas || !column.kinds || column.kinds.includes(thing.data.kind)
				? good({ ...thing.data })
				: bad("This column takes other things.");
		}
		case "reminder": {
			if (!DbReminderValue.safeParse(value).success)
				return bad("This is not a reminder.");
			return Object.keys(value as object).length
				? good(structuredCopy(value) as JsonValue)
				: good(undefined);
		}
		default:
			return bad("This column needs a newer neod.");
	}
}

const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A day and an instant that can be worked with: an unreal month or an instant beyond the calendar throws later. */
const REAL_DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const usableInstant = (v: unknown): boolean =>
	typeof v === "number" && v >= -6.2e13 && v <= 2.5e14;

/**
 * A stored date, or null. A look at the shape and at whether it can be worked with: what is stored went through
 * `DbDateValue`, and this runs for every entry at every filter and sort, where the full check costs too much.
 */
export function asDate(value: unknown): DbDate | null {
	if (typeof value !== "object" || value === null) return null;
	const { time, start, end } = value as Record<string, unknown>;
	const fits =
		time === true
			? usableInstant
			: time === false
				? (v: unknown) => typeof v === "string" && REAL_DAY.test(v)
				: null;
	return fits?.(start) && (end === undefined || fits(end))
		? (value as DbDate)
		: null;
}

/**
 * A date as text: the day, or the instant with the clock of `timeZone` (the server's; without one, UTC) and its offset,
 * with "–" before an end.
 */
export function dateText(date: DbDate, timeZone = "UTC"): string {
	const one = (v: string | number) =>
		typeof v === "string" ? v : isoInZone(v, timeZone);
	return date.end === undefined
		? one(date.start)
		: `${one(date.start)} – ${one(date.end)}`;
}

/**
 * What a cell says, as plain text: for the search, the sort and the list of what a type change loses. "" for an empty cell,
 * a value that does not fit its column (a deleted choice), an unknown type, and a page (its title is not known here).
 */
export function valueText(
	column: DbColumn,
	value: unknown,
	timeZone?: string,
): string {
	if (value === undefined || value === null) return "";
	const name = (id: unknown) =>
		column.options?.find((o) => o.id === id)?.name ?? "";
	switch (column.type) {
		case "text":
		case "link":
			return typeof value === "string" ? value : "";
		case "number":
			return typeof value === "number" ? String(value) : "";
		case "checkbox":
			return value === true ? "Yes" : "";
		case "date": {
			const date = asDate(value);
			return date ? dateText(date, timeZone) : "";
		}
		case "choice":
			return name(value);
		case "choices":
			return Array.isArray(value)
				? value.map(name).filter(Boolean).join(", ")
				: "";
		case "file":
			return Array.isArray(value)
				? value
						.map((f) => DbFileRef.safeParse(f).data?.name ?? "")
						.filter(Boolean)
						.join(", ")
				: "";
		case "thing":
			return DbThingValue.safeParse(value).data?.name ?? "";
		case "reminder":
			return reminderValueText(value, timeZone);
		default:
			return "";
	}
}

// What was typed, as the value of a cell, or why it cannot be one. In the words that stand at the field.
import {
	checkValue,
	type DbColumn,
	NOTES_DB_LIMITS,
	NoteTitle,
	TITLE_COLUMN,
} from "@neo/shared";
import { parseNumberInput } from "./model";

export type Typed =
	{ ok: true; value: unknown } | { ok: false; message: string };

const bad = (message: string): Typed => ({ ok: false, message });

const TITLE_CHARS = 200;

const tooLong = (what: string, limit: number, length: number): Typed =>
	bad(
		`${what} can have up to ${limit.toLocaleString("en-GB")} characters, this has ${length.toLocaleString("en-GB")}.`,
	);

export function checkTyped(column: DbColumn, text: string): Typed {
	if (column.id === TITLE_COLUMN) {
		const title = NoteTitle.safeParse(text);
		if (title.success) return { ok: true, value: title.data };
		const { length } = text.trim();
		if (length === 0) return bad("Give it a title.");
		if (length > TITLE_CHARS) return tooLong("A title", TITLE_CHARS, length);
		return bad("Use plain characters only.");
	}
	if (column.type === "number") {
		const number = parseNumberInput(text);
		return number.ok
			? { ok: true, value: number.value }
			: bad("Type a number, such as 12 or 12,5.");
	}
	if (text.trim() === "") return { ok: true, value: undefined };
	const limit =
		column.type === "link"
			? NOTES_DB_LIMITS.linkChars
			: NOTES_DB_LIMITS.textChars;
	if (text.length > limit)
		return tooLong(
			column.type === "link" ? "A link" : "A text",
			limit,
			text.length,
		);
	const checked = checkValue(column, text);
	return checked.ok ? { ok: true, value: text } : bad(checked.message);
}

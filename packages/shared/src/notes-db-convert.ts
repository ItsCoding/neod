import { PLAIN_TEXT } from "./desktop-prefs.js";
import type { DbState } from "./notes-db-apply.js";
import {
	type DbColumn,
	DbDay,
	type DbEntry,
	type DbOption,
	type JsonValue,
	type KnownColumnType,
	linkHref,
	NOTES_DB_COLOURS,
	NOTES_DB_LIMITS,
	type ThingKind,
} from "./notes-db-types.js";
import { asDate, checkValue, valueText } from "./notes-db-value.js";

// Changing a column's type: what every value becomes, and the list of what would be lost, shown before. Pure.

export interface Converted {
	/** Undefined: the cell is empty. */
	value: JsonValue | undefined;
	/** Something of the old value is not in the new one. */
	lost: boolean;
}

const YES = new Set(["true", "yes", "1", "x"]);
const NO = new Set(["false", "no", "0", ""]);
const NUMBER = /^-?(\d+([.,]\d+)?|[.,]\d+)$/;
/** "1,000" is a thousand in one country and one in another. */
const THREE_DECIMALS = /[.,]\d{3}$/;
const INSTANT =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** The names written in a text, in a column of several choices. */
const written = (text: string): string[] =>
	text
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);

/** The names a text stands for. */
const parts = (text: string): string[] => [...new Set(written(text))];

const optionByName = (column: DbColumn, name: string): DbOption | undefined =>
	column.options?.find((o) => o.name === name);

/**
 * What a value of column `from` becomes in column `to`. Choices keep their ids between one choice and several when the new
 * column has the same choices; everything else goes by name or by text.
 */
export function convertValue(
	from: DbColumn,
	to: DbColumn,
	value: unknown,
	timeZone?: string,
): Converted {
	const text = valueText(from, value, timeZone);
	const empty = value === undefined || value === null;
	if (empty) return { value: undefined, lost: false };
	const nothing: Converted = { value: undefined, lost: true };
	const ticked = from.type === "checkbox" && value === true;
	const done = (candidate: unknown, lost = false): Converted => {
		const checked = checkValue(to, candidate);
		return checked.ok
			? {
					value: checked.value,
					lost: lost || (checked.value === undefined && candidate !== false),
				}
			: nothing;
	};
	// A page is only its id here: it means nothing as anything else.
	if (from.type === "page" || (!text && !ticked)) return nothing;
	const choiceSource = from.type === "choice" || from.type === "choices";
	const ids = !choiceSource
		? []
		: (Array.isArray(value) ? value : [value]).filter(
				(id): id is string => from.options?.some((o) => o.id === id) === true,
			);
	switch (to.type) {
		case "text":
			// Files and things keep only their names.
			return done(text, ["file", "thing", "reminder"].includes(from.type));
		case "link":
			return linkHref(text) && PLAIN_TEXT.test(text) ? done(text) : nothing;
		case "number": {
			if (ticked) return done(1);
			const typed = text.trim().replace(",", ".");
			if (!NUMBER.test(typed)) return nothing;
			const number = Number(typed);
			// Lost when it is not written back as it was typed: leading or trailing zeros, more digits than a number holds.
			return done(
				number,
				String(number) !== typed || THREE_DECIMALS.test(typed),
			);
		}
		case "checkbox": {
			if (ticked) return done(true);
			const word = text.trim().toLowerCase();
			if (YES.has(word)) return done(true);
			return NO.has(word) ? done(false) : nothing;
		}
		case "date": {
			const date = asDate(value);
			if (date && from.type === "date") return done(date);
			const word = text.trim();
			if (DbDay.safeParse(word).success)
				return done({ time: false, start: word });
			// (Date.parse takes the 30th of February as the 2nd of March)
			const at =
				INSTANT.test(word) && DbDay.safeParse(word.slice(0, 10)).success
					? Date.parse(word)
					: Number.NaN;
			return Number.isNaN(at) ? nothing : done({ time: true, start: at });
		}
		case "choice":
		case "choices": {
			const several = to.type === "choices";
			let found: (string | undefined)[];
			/** A name written twice is one choice. */
			let twice = false;
			if (choiceSource)
				found = ids.map((id) =>
					to.options?.some((o) => o.id === id)
						? id
						: optionByName(
								to,
								from.options?.find((o) => o.id === id)?.name ?? "",
							)?.id,
				);
			else {
				const names =
					from.type === "checkbox"
						? ["Yes"]
						: several
							? parts(text)
							: [text.trim()];
				twice = several && written(text).length > names.length;
				found = names.map((name) => optionByName(to, name)?.id);
			}
			const known = found.filter((id): id is string => id !== undefined);
			const first = known[0];
			if (first === undefined) return nothing;
			// Two choices of one name become one.
			return several
				? done(
						known,
						twice ||
							known.length < found.length ||
							new Set(known).size < known.length,
					)
				: done(first, found.length > 1 || known.length < found.length);
		}
		default:
			// file, page, thing: nothing turns into these.
			return nothing;
	}
}

export interface TypeChangeTarget {
	type: Exclude<KnownColumnType, never>;
	/** For thing. */
	kinds?: ThingKind[];
	/** For status: the thing columns it reads. */
	from?: string[];
}

export interface TypeLoss {
	entryId: string;
	title: string;
	/** What the cell says now. */
	before: string;
	/** What it will say; "" for empty. */
	after: string;
}

export type TypeChangePlan =
	| {
			ok: true;
			/** The command to apply: the new column has a new id. */
			command: { op: "column.changeType"; column: string; to: DbColumn };
			/** Every entry that loses something, also deleted ones, in the own order. */
			lost: TypeLoss[];
			/** How many entries have a value now. */
			filled: number;
	  }
	| { ok: false; message: string };

const ownOrder = (a: DbEntry, b: DbEntry): number =>
	a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : a.id < b.id ? -1 : 1;

/** The names that become choices, in the order in which they first appear. */
function namesFor(
	column: DbColumn,
	several: boolean,
	entries: readonly DbEntry[],
	timeZone: string | undefined,
): string[] {
	const names = new Set<string>();
	for (const entry of entries) {
		const value = entry.values[column.id];
		if (value === undefined) continue;
		const text =
			column.type === "checkbox" ? "Yes" : valueText(column, value, timeZone);
		for (const name of several ? parts(text) : [text.trim()])
			if (
				name &&
				name.length <= NOTES_DB_LIMITS.nameChars &&
				PLAIN_TEXT.test(name) &&
				names.size < NOTES_DB_LIMITS.options
			)
				names.add(name);
	}
	return [...names];
}

/**
 * Prepares a change of type: the new column (with choices made from the values, if it becomes a choice) and what would be
 * lost. Needs a state with all entries. `newId` gives a fresh id at every call; it is the only source of chance.
 */
export function planTypeChange(
	state: DbState,
	columnId: string,
	target: TypeChangeTarget,
	newId: () => string,
): TypeChangePlan {
	const from = state.schema.columns.find((c) => c.id === columnId);
	if (!from) return { ok: false, message: "This column was deleted." };
	if (state.entries.size < state.stats.total)
		return { ok: false, message: "Not all entries are loaded." };
	const entries = [...state.entries.values()].sort(ownOrder);
	const to: DbColumn = { id: newId(), name: from.name, type: target.type };
	if (target.type === "choice" || target.type === "choices") {
		to.options =
			from.options && (from.type === "choice" || from.type === "choices")
				? from.options.map((o) => ({ ...o }))
				: namesFor(
						from,
						target.type === "choices",
						entries,
						state.timeZone,
					).map((name, i) => ({
						id: newId(),
						name,
						colour: NOTES_DB_COLOURS[
							i % NOTES_DB_COLOURS.length
						] as DbOption["colour"],
					}));
	}
	if (target.type === "thing" && target.kinds) to.kinds = [...target.kinds];
	if (target.type === "status") to.from = [...(target.from ?? [])];
	const lost: TypeLoss[] = [];
	let filled = 0;
	for (const entry of entries) {
		const value = entry.values[columnId];
		if (value === undefined) continue;
		filled++;
		const result = convertValue(from, to, value, state.timeZone);
		if (result.lost)
			lost.push({
				entryId: entry.id,
				title: entry.title,
				before: valueText(from, value, state.timeZone),
				after:
					result.value === undefined
						? ""
						: valueText(to, result.value, state.timeZone),
			});
	}
	return {
		ok: true,
		command: { op: "column.changeType", column: columnId, to },
		lost,
		filled,
	};
}

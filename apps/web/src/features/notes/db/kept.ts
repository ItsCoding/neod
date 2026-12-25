// What was typed in a database and is not saved, kept for as long as this window is open: a field that had to go without
// saving (the page was left, the connection was down) finds it again, and only Enter, Save or a new edit saves it then.
import { type DbEntry, type DbSchema, TITLE_COLUMN } from "@neo/shared";
import { useEffect, useRef } from "react";

export type Kept = {
	databaseId: string;
	/** What the field is for, such as "Cost of Order tiles". */
	what: string;
	text: string;
	/** What was saved when it was typed. */
	was: string;
	/** What it is typed into: it is forgotten when one of these goes. */
	entry?: string;
	column?: string;
	type?: string;
	view?: string;
	option?: string;
};

const kept = new Map<string, Kept>();

export const readTyped = (key: string): Kept | undefined => kept.get(key);
export const keepTyped = (key: string, typed: Kept): void => {
	kept.set(key, typed);
};
export const forgetTyped = (key: string): void => {
	kept.delete(key);
};
/** Only for tests: the page itself never drops all of them. */
export const forgetAllTyped = (): void => kept.clear();
export const keptIn = (databaseId: string): [string, Kept][] =>
	[...kept].filter(([, typed]) => typed.databaseId === databaseId);

/** What is kept for databases that are not among these any more. */
export const keptOutside = (databaseIds: Set<string>): [string, Kept][] =>
	[...kept].filter(([, typed]) => !databaseIds.has(typed.databaseId));

/** Why there is no place for it any more; null while there is. */
export function whyGone(
	typed: Kept,
	schema: DbSchema,
	entries: {
		gone(id: string): boolean;
		entry(id: string): DbEntry | undefined;
	},
): string | null {
	const column = schema.columns.find((c) => c.id === typed.column);
	// A change of type makes a new column, so that one is gone too.
	if (typed.column && typed.column !== TITLE_COLUMN && !column)
		return "Its column was deleted or changed to another type.";
	if (typed.option && !column?.options?.some((o) => o.id === typed.option))
		return "The choice was deleted meanwhile.";
	if (typed.view && !schema.views.some((v) => v.id === typed.view))
		return "The view was deleted meanwhile.";
	if (
		typed.entry &&
		(entries.gone(typed.entry) ||
			(entries.entry(typed.entry)?.deletedAt ?? null) !== null)
	)
		return "The entry was deleted meanwhile.";
	return null;
}

/** The open fields, each saying whether it holds something that is not saved. */
const open = new Set<() => boolean>();
export function watchUnsaved(unsaved: () => boolean): () => void {
	open.add(unsaved);
	return () => {
		open.delete(unsaved);
	};
}

/** Has the browser ask before this window goes, while `unsaved` says so. */
export function useUnsaved(unsaved: () => boolean): void {
	const latest = useRef(unsaved);
	latest.current = unsaved;
	useEffect(() => watchUnsaved(() => latest.current()), []);
}

// A reload or a closed tab ends this window: the browser asks first.
window.addEventListener("beforeunload", (event) => {
	if (kept.size > 0 || [...open].some((unsaved) => unsaved()))
		event.preventDefault();
});

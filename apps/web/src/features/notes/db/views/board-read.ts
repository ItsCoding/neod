// How the store reads a board: the first cards of every group, then as many of a group as were shown before.
import type {
	DbColumn,
	DbEntry,
	DbSchema,
	NotesDbEntriesInput,
	NotesDbPage,
} from "@neo/shared";
import type { NotesDbApi } from "../api";
import {
	type BoardGroupRead,
	type BoardKey,
	type BoardRead,
	boardColumn,
	groupKeys,
} from "./board-model";
import type { CalendarRead } from "./calendar-read";

export const BOARD_PART = 50;

/** What the store keeps of an answer, with what it noted about the groups. */
export type BoardPage = Omit<NotesDbPage, "entries" | "rev"> & {
	board?: BoardRead;
	calendar?: CalendarRead;
};

/** The column a view is a board by, if it is one that can be shown. */
export function showsBoard(schema: DbSchema, viewId: string | null) {
	const view = schema.views.find((v) => v.id === viewId);
	if (view?.kind !== "board") return;
	const found = boardColumn(schema, view);
	return found.problem ? undefined : found.column;
}

/** Splits an answer for all groups into what each of them got. */
const shares = (page: NotesDbPage) => {
	let from = 0;
	return (page.groups ?? []).map((group) => {
		const entries = page.entries.slice(from, from + (group.shown ?? 0));
		from += group.shown ?? 0;
		return { group, entries };
	});
};

async function groupPart(
	api: NotesDbApi,
	input: NotesDbEntriesInput,
	key: BoardKey,
	cursor: string,
) {
	const page = await api.entries({
		...input,
		groupKey: key,
		cursor,
		limit: BOARD_PART,
	});
	return {
		entries: page.entries,
		info: page.groups?.find((g) => g.key === key),
	};
}

export async function readBoard(
	api: NotesDbApi,
	input: NotesDbEntriesInput,
	column: DbColumn,
	before: BoardRead | undefined,
) {
	const page = await api.entries({ ...input, perGroup: BOARD_PART });
	const entries: DbEntry[] = [];
	const groups: BoardGroupRead[] = [];
	for (const { group, entries: first } of shares(page)) {
		const shown =
			before?.column === column.id
				? (before.groups.find((g) => g.key === group.key)?.ids.size ?? 0)
				: 0;
		const own = [...first];
		let next = group.next ?? null;
		while (next && own.length < shown) {
			const part = await groupPart(api, input, group.key, next);
			own.push(...part.entries);
			next = part.info?.next ?? null;
		}
		entries.push(...own);
		groups.push({
			key: group.key,
			count: group.count,
			next,
			ids: new Set(own.map((e) => e.id)),
		});
	}
	const board: BoardRead = {
		column: column.id,
		groups,
		keys: new Map(entries.map((e) => [e.id, groupKeys(column, e)] as const)),
	};
	return { ...page, entries, next: null, board };
}

export async function moreOfGroup(
	api: NotesDbApi,
	input: NotesDbEntriesInput,
	board: BoardRead,
	key: BoardKey,
	column: DbColumn,
) {
	const group = board.groups.find((g) => g.key === key);
	if (!group?.next) return null;
	const part = await groupPart(api, input, key, group.next);
	const keys = new Map(board.keys);
	for (const entry of part.entries)
		if (!keys.has(entry.id)) keys.set(entry.id, groupKeys(column, entry));
	return {
		entries: part.entries,
		board: {
			...board,
			keys,
			groups: board.groups.map((g) =>
				g === group
					? {
							...g,
							count: part.info?.count ?? g.count,
							next: part.info?.next ?? null,
							ids: new Set([...g.ids, ...part.entries.map((e) => e.id)]),
						}
					: g,
			),
		},
	};
}

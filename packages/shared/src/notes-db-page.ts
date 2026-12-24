import { NeoError } from "./errors.js";
import type { NotesDbGroupInfo } from "./notes-db-api.js";
import type { DbGroup } from "./notes-db-query.js";
import type { DbEntry } from "./notes-db-types.js";

// The pages of a list of entries and of its groups, and their cursors. Pure.

/**
 * A cursor names the last few entries of the page before and where the next one began: an entry that was added, deleted or
 * moved between two pages then neither hides one nor shows one twice.
 */
const ANCHORS = 3;

function cursorAt(start: number, list: readonly { key: string }[]): string {
	const last = list.slice(Math.max(0, start - ANCHORS), start);
	return [start, ...last.map((item) => item.key)].join(",");
}

function startAfter(cursor: string, list: readonly { key: string }[]): number {
	const [first, ...anchors] = cursor.split(",");
	const start = Number(first);
	if (!Number.isInteger(start) || start < 0)
		throw new NeoError("INVALID", "Bad cursor");
	const wanted = new Set(anchors);
	const at = new Map<string, number>();
	for (const [i, item] of list.entries())
		if (wanted.has(item.key)) at.set(item.key, i);
	const found = anchors.flatMap((key, i) => {
		const now = at.get(key);
		return now === undefined
			? []
			: [{ now, moved: now - (start - anchors.length + i) }];
	});
	if (found.length === 0) return Math.min(start, list.length);
	// How far the entries there have moved: the middle one of three, of two the smaller one. An anchor that moved much
	// further than that was moved itself and says nothing.
	const shifts = found.map((f) => f.moved).sort((a, b) => a - b);
	const usual = (
		shifts.length === 3
			? shifts[1]
			: shifts.sort((a, b) => Math.abs(a) - Math.abs(b))[0]
	) as number;
	const last = found.filter((f) => Math.abs(f.moved - usual) <= 1).at(-1);
	return (last as { now: number }).now + 1;
}

/** `limit` items of a list after `cursor`, and the cursor after them. A key is what an item is found again by. */
export function pageOfList(
	list: readonly { entry: DbEntry; key: string }[],
	cursor: string | undefined,
	limit: number,
): { entries: DbEntry[]; next: string | null } {
	const from = cursor ? startAfter(cursor, list) : 0;
	const to = Math.min(from + limit, list.length);
	return {
		entries: list.slice(from, to).map((item) => item.entry),
		next: to < list.length ? cursorAt(to, list) : null,
	};
}

/**
 * With `groupKey` one group from `cursor`, `limit` entries; else the first `perGroup` (or `limit`) of every group. Each
 * group says how many of the entries are its own, and has its cursor.
 */
export function pageOfGroups(
	groups: readonly DbGroup[],
	ask: {
		perGroup?: number;
		/** Groups that are counted, and none of whose entries are sent. */
		closed?: readonly string[];
		groupKey?: string | null;
		cursor?: string;
		limit?: number;
	},
): { entries: DbEntry[]; groups: NotesDbGroupInfo[] } {
	const one = ask.groupKey !== undefined;
	const size = (one ? ask.limit : ask.perGroup) ?? ask.limit ?? 100;
	const entries: DbEntry[] = [];
	const infos = groups.map((group): NotesDbGroupInfo => {
		const info = {
			key: group.key,
			label: group.label,
			count: group.entries.length,
		};
		if (one && group.key !== ask.groupKey) return { ...info, shown: 0 };
		if (!one && group.key !== null && ask.closed?.includes(group.key))
			return { ...info, shown: 0, next: null };
		const page = pageOfList(
			group.entries.map((entry) => ({ entry, key: entry.id })),
			one ? ask.cursor : undefined,
			size,
		);
		entries.push(...page.entries);
		return { ...info, shown: page.entries.length, next: page.next };
	});
	return { entries, groups: infos };
}

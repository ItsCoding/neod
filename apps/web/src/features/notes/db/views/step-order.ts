// The order next and previous of the entry panel go through, on a board and in a to-do list: the groups as shown, one
// after the other. A group may hold more than was read; that is read before the group is left.
import type { DbEntry, DbSchema, DbSort, DbView } from "@neo/shared";
import type { CellContext } from "../CellValue";
import type { DbSnapshot, DbStore } from "../store";
import { boardColumn, groupsNow } from "./board-model";
import { calendarOrder } from "./calendar-model";

export type StepOrder = {
	list: readonly DbEntry[];
	at: number;
	/** Reads the rest of the group the entry stands in: set when the next one would pass over it. */
	more?: () => Promise<void>;
};

export function stepOrder({
	store,
	db,
	schema,
	view,
	sorts,
	context,
	entry,
}: {
	store: DbStore;
	db: DbSnapshot;
	schema: DbSchema;
	/** None: the entries as a table. */
	view: DbView | undefined;
	sorts: readonly DbSort[] | undefined;
	context: CellContext;
	entry: string;
}): StepOrder {
	let groups: { entries: readonly DbEntry[]; more?: () => Promise<void> }[];
	const column =
		view?.kind === "board" ? boardColumn(schema, view).column : undefined;
	if (column)
		groups = groupsNow({
			schema,
			column,
			rows: db.rows,
			read: db.board,
			sorts,
			ctx: { ...context, now: Date.now() },
		}).map((g) => ({
			entries: g.entries,
			more: g.more ? () => store.loadGroup(g.key) : undefined,
		}));
	else if (view?.kind === "calendar" && view.dateBy) {
		// By date, then those without one.
		const dated = calendarOrder(
			db.rows,
			view.dateBy,
			db.timeZone,
			sorts?.length ? { schema, sorts } : undefined,
		).map((d) => d.entry);
		const has = new Set(dated);
		groups = [{ entries: [...dated, ...db.rows.filter((e) => !has.has(e))] }];
	} else if (db.due)
		groups = db.due.groups.map((g) => ({
			entries: g.entries,
			more: g.more ? () => store.loadDueGroup(g.key) : undefined,
		}));
	else
		groups = [
			{ entries: db.rows, more: db.hasMore ? store.loadMore : undefined },
		];
	// A card of several choices stands in more than one group: it counts where it comes first.
	const home = new Map<string, number>();
	const list: DbEntry[] = [];
	for (const [i, group] of groups.entries())
		for (const e of group.entries)
			if (!home.has(e.id)) {
				home.set(e.id, i);
				list.push(e);
			}
	const at = list.findIndex((e) => e.id === entry);
	const own = home.get(entry);
	const next = list[at + 1];
	const leaving = !next || home.get(next.id) !== own;
	return {
		list,
		at,
		more: own !== undefined && leaving ? groups[own]?.more : undefined,
	};
}

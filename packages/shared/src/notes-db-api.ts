import { z } from "zod";
import { NoteId, NoteTitle } from "./notes.js";
import type { DbCommand, DbSkipped, DbStats } from "./notes-db-apply.js";
import type { TypeLoss } from "./notes-db-convert.js";
import type { DbRenumbered } from "./notes-db-renumber.js";
import {
	type DbColumn,
	DbDateValue,
	DbDay,
	type DbEntry,
	DbFilter,
	type DbOption,
	type DbReminderValue,
	type DbSchema,
	DbSort,
	type JsonValue,
	NOTES_DB_COLUMN_TYPES,
	NOTES_DB_LIMITS,
	NotesDbId,
	ThingKind,
	TITLE_COLUMN,
} from "./notes-db-types.js";

// The router `notes.db.*` as server and web know it (commands go to `notes.db.change`): what goes in (zod) and what comes back (types), and the templates of a
// new database. Entries travel as plain `DbEntry`, so that the pure functions take them as they come. Pure.

// --- templates --------------------------------------------------------------------------------------------------------

export const NotesDbTemplate = z.enum(["empty", "todo", "board", "reading"]);
export type NotesDbTemplate = z.infer<typeof NotesDbTemplate>;

/** What the "New database" dialog offers, in this order. */
export const NOTES_DB_TEMPLATES: readonly {
	id: NotesDbTemplate;
	name: string;
	description: string;
}[] = [
	{
		id: "empty",
		name: "Empty table",
		description: "One column “Name”. Add what you need.",
	},
	{
		id: "todo",
		name: "To-do list",
		description: "Done, due date and reminder. Shows what is left to do.",
	},
	{
		id: "board",
		name: "Project board",
		description: "Status, area, due date. Opens as a board.",
	},
	{
		id: "reading",
		name: "Reading list",
		description: "Author, status, link, rating 1–5 (a number).",
	},
];

/**
 * The columns, views and roles of a new database. `newId` gives a fresh id at every call.
 */
export function notesDbTemplate(
	template: NotesDbTemplate,
	newId: () => string,
): DbSchema {
	const column = (
		name: string,
		type: DbColumn["type"],
		more: Partial<DbColumn> = {},
	): DbColumn => ({ id: newId(), name, type, ...more });
	const choices = (...list: [string, DbOption["colour"]][]): DbOption[] =>
		list.map(([name, colour]) => ({ id: newId(), name, colour }));
	const table = (name: string, more: object = {}) => ({
		id: newId(),
		name,
		kind: "table",
		...more,
	});

	switch (template) {
		case "empty":
			return {
				titleName: "Name",
				columns: [],
				views: [table("Table")],
				roles: {},
			};
		case "todo": {
			const done = column("Done", "checkbox");
			const due = column("Due", "date");
			const reminder = column("Reminder", "reminder");
			return {
				titleName: "Name",
				columns: [done, due, reminder],
				views: [{ ...table("To do"), kind: "todo" }, table("All")],
				roles: {
					done: { column: done.id },
					due: { column: due.id },
					reminder: { column: reminder.id },
				},
			};
		}
		case "board": {
			const status = column("Status", "choice", {
				options: choices(
					["Idea", "gray"],
					["Planned", "blue"],
					["Doing", "orange"],
					["Waiting", "purple"],
					["Done", "green"],
				),
			});
			const area = column("Area", "choices", { options: [] });
			const due = column("Due", "date");
			return {
				titleName: "Name",
				columns: [status, area, due],
				views: [
					table("By status", { kind: "board", groupBy: status.id }),
					table("Table"),
				],
				roles: {
					done: {
						column: status.id,
						option: (status.options as DbOption[])[4]?.id as string,
					},
					due: { column: due.id },
				},
			};
		}
		case "reading":
			return {
				titleName: "Title",
				columns: [
					column("Author", "text"),
					column("Status", "choice", {
						options: choices(
							["To read", "gray"],
							["Reading", "orange"],
							["Finished", "green"],
						),
					}),
					column("Link", "link"),
					column("Rating", "number"),
				],
				views: [table("Table")],
				roles: {},
			};
	}
}

// --- what goes in -----------------------------------------------------------------------------------------------------

export const NotesDbCreateInput = z.object({
	parentId: NoteId.nullable(),
	title: NoteTitle,
	template: NotesDbTemplate,
});
export type NotesDbCreateInput = z.infer<typeof NotesDbCreateInput>;

/** `id` is the note id of the database, everywhere. */
export const NotesDbIdInput = z.object({ id: NoteId });
export type NotesDbIdInput = z.infer<typeof NotesDbIdInput>;

export const NotesDbEntryInput = z.object({ id: NoteId, entryId: NotesDbId });
export type NotesDbEntryInput = z.infer<typeof NotesDbEntryInput>;

export const NotesDbByPageInput = z.object({ pageId: NoteId });
export type NotesDbByPageInput = z.infer<typeof NotesDbByPageInput>;
/** Which entry a page belongs to, also a deleted one; null for any other page. */
export type NotesDbEntryOfPage = { id: string; entryId: string } | null;

const ColumnRef = z.union([NotesDbId, z.literal(TITLE_COLUMN)]);

export const NotesDbEntriesInput = z.object({
	id: NoteId,
	/** A saved view: its filter, sorts, grouping and sums. */
	view: NotesDbId.optional(),
	/** One's own instead of the view's filter or sorts. */
	filter: DbFilter.optional(),
	sorts: z.array(DbSort).max(NOTES_DB_LIMITS.sorts).optional(),
	/** The extra filter of the place the database is shown in. */
	extra: DbFilter.optional(),
	search: z.string().max(200).optional(),
	/**
	 * Instead of the view's `groupBy`. "due" groups a to-do list by its roles (`DB_DUE_GROUPS`); a view of kind "todo"
	 * does that without being told.
	 */
	group: z.union([ColumnRef, z.literal("due")]).optional(),
	/**
	 * With a grouping: this many entries of every group, and a cursor per group, instead of one list cut into pages.
	 */
	perGroup: z.number().int().min(1).max(100).optional(),
	/** With `perGroup`: these groups are counted, and none of their entries are sent (a folded "Done"). */
	closed: z.array(z.string().max(20)).max(10).optional(),
	/** With a grouping: only this group (`NotesDbGroupInfo.key`), from `cursor`, `limit` at a time. */
	groupKey: z.string().max(NOTES_DB_LIMITS.textChars).nullable().optional(),
	/** `next` of the page before, or of the group. */
	cursor: z.string().max(100).optional(),
	limit: z.number().int().min(1).max(100).default(100),
	/** The zone of `NotesDbInfo`. Not looked at: the server counts days in its own. */
	timeZone: z.string().max(64),
});
export type NotesDbEntriesInput = z.input<typeof NotesDbEntriesInput>;

/** Chosen by the device for one request, so that sending it again does nothing again. */
export const NotesDbCommandId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

export const NotesDbApplyInput = z.object({
	id: NoteId,
	commandId: NotesDbCommandId,
	/** `DbCommand[]`; checked with `parseDbCommands`. */
	commands: z.array(z.unknown()).min(1).max(NOTES_DB_LIMITS.commands),
	/** These are inverses being applied: what another device changed meanwhile is skipped. */
	undo: z.boolean().optional(),
	/**
	 * Done only when the database is still at this revision: for a change the owner said yes to after seeing what it does
	 * (a type change and its list of losses).
	 */
	ifRev: z.number().int().nonnegative().optional(),
});
export type NotesDbApplyInput = z.infer<typeof NotesDbApplyInput>;

export const NotesDbPlanTypeInput = z.object({
	id: NoteId,
	columnId: NotesDbId,
	to: z.object({
		type: z.enum(NOTES_DB_COLUMN_TYPES),
		kinds: z.array(ThingKind).max(20).optional(),
		from: z.array(NotesDbId).max(10).optional(),
	}),
});
export type NotesDbPlanTypeInput = z.infer<typeof NotesDbPlanTypeInput>;

export const NotesDbWatchInput = z.object({
	id: NoteId,
	/** The last revision this device has. */
	rev: z.number().int().nonnegative(),
});
export type NotesDbWatchInput = z.infer<typeof NotesDbWatchInput>;

export const NotesDbVersionInput = z.object({
	id: NoteId,
	versionId: NotesDbId,
});
export type NotesDbVersionInput = z.infer<typeof NotesDbVersionInput>;

export const NotesDbKeepVersionInput = z.object({
	id: NoteId,
	/** Names this version or, with `name` null, takes its name away. Without it the columns as they are now are kept. */
	versionId: NotesDbId.optional(),
	name: z.string().trim().min(1).max(120).nullable(),
});
export type NotesDbKeepVersionInput = z.infer<typeof NotesDbKeepVersionInput>;

export const NotesDbRestoreVersionInput = z.object({
	id: NoteId,
	versionId: NotesDbId,
	commandId: NotesDbCommandId,
	/**
	 * To undo a restore: restore its `keptId` and give its `schemaHash` here. Refused when the columns and views were changed
	 * since.
	 */
	expect: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
});
export type NotesDbRestoreVersionInput = z.infer<
	typeof NotesDbRestoreVersionInput
>;

export const NotesDbDeletedInput = z.object({
	id: NoteId,
	cursor: z.string().max(100).optional(),
});
export type NotesDbDeletedInput = z.infer<typeof NotesDbDeletedInput>;

/** How many days after today count as "the next days" of a to-do list. */
export const NOTES_DB_WEEK_DAYS = 7;
/** The list `quickAdd` makes when there is none. */
export const NOTES_DB_NEW_LIST = "To-dos";

/** The groups of a to-do list (`group: "due"`), in the order they are shown. */
export const DB_DUE_GROUPS = [
	"overdue",
	"today",
	"week",
	"later",
	"none",
	"done",
] as const;
export type DbDueGroup = (typeof DB_DUE_GROUPS)[number];

/** `notes.db.range`: the entries of a calendar, from the day `from` to the day `to`, both included. */
export const NotesDbRangeInput = z
	.object({
		id: NoteId,
		/** A saved view: its filter. */
		view: NotesDbId.optional(),
		/** The extra filter of the place the database is shown in. */
		extra: DbFilter.optional(),
		search: z.string().max(200).optional(),
		/** The date column the calendar places by. */
		column: NotesDbId,
		/** A filter not saved in the view: it takes the view's place. */
		filter: DbFilter.optional(),
		/** Also the first so many of the entries without a date. */
		without: z.number().int().min(1).max(500).optional(),
		from: DbDay,
		to: DbDay,
		limit: z.number().int().min(1).max(500).default(500),
	})
	.refine((r) => r.to >= r.from, "Ends before it starts");
export type NotesDbRangeInput = z.input<typeof NotesDbRangeInput>;

/** `notes.db.todos` */
export const NotesDbTodosInput = z.object({
	days: z.number().int().min(1).max(31).default(NOTES_DB_WEEK_DAYS),
});
export type NotesDbTodosInput = z.input<typeof NotesDbTodosInput>;

/** `notes.db.tick`: ticks or unticks an entry, whatever "done" means in that list. */
export const NotesDbTickInput = z.object({
	id: NoteId,
	entryId: NotesDbId,
	done: z.boolean(),
	commandId: NotesDbCommandId,
});
export type NotesDbTickInput = z.infer<typeof NotesDbTickInput>;

/** `notes.db.quickAdd` */
export const NotesDbQuickAddInput = z.object({
	/** The list. Without it: the one used last, else the first to-do list, else a new one. */
	id: NoteId.optional(),
	title: NoteTitle,
	due: DbDateValue.optional(),
	commandId: NotesDbCommandId,
});
export type NotesDbQuickAddInput = z.infer<typeof NotesDbQuickAddInput>;

export const NOTES_DB_FROM_LIST_ITEMS = 1_000;

/** `notes.db.fromList`: a new to-do list out of a check list, all of it or nothing. */
export const NotesDbFromListInput = z.object({
	parentId: NoteId.nullable(),
	/**
	 * The page the list comes from: a version of it is kept, and the database goes into its folder (`parentId` is then not
	 * looked at). The new pages get copies of their own of the files they show.
	 */
	source: NoteId.optional(),
	title: NoteTitle,
	items: z
		.array(
			z.object({
				title: NoteTitle,
				done: z.boolean(),
				/** The blocks of the entry's page, when the item holds more than its title can. */
				content: z.array(z.unknown()).min(1).max(1_000).optional(),
			}),
		)
		.min(1)
		.max(NOTES_DB_FROM_LIST_ITEMS, "At most 1,000 items"),
	commandId: NotesDbCommandId,
});
export type NotesDbFromListInput = z.infer<typeof NotesDbFromListInput>;

/** `notes.db.discardList`: undoes `fromList`, unless the database was touched since (`stamp` is what `fromList` said). */
export const NotesDbDiscardListInput = z.object({
	id: NoteId,
	stamp: z.string().min(1).max(100),
});
export type NotesDbDiscardListInput = z.infer<typeof NotesDbDiscardListInput>;

/** `notes.db.setReminderTime`: the time a date without a time counts as, "09:00". */
export const NotesDbReminderTimeInput = z.object({
	time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Not a time of day"),
});
export type NotesDbReminderTimeInput = z.infer<typeof NotesDbReminderTimeInput>;

// --- what comes back --------------------------------------------------------------------------------------------------

/** `notes.db.reminders`, and what `notes.db.setReminderTime` gives back. */
export interface NotesDbReminders {
	/** The time a date without a time counts as. */
	dayTime: string;
	/** Devices that get push messages; with none, no reminder can reach anybody. */
	devices: number;
	/** The switch of reminders in Settings > Notifications. */
	on: boolean;
	/** The server's zone. */
	timeZone: string;
}

/** A repeating entry that was ticked by the request, and what came of it. */
export interface NotesDbRepeated {
	/** The one that was ticked. */
	entryId: string;
	/** The next one, made in the same change; null when there is none. */
	next: { entryId: string; title: string; due: DbDateValue } | null;
	/** With no next one: its rule is over ("That was the last one."), or the database is full. */
	why?: "until" | "full";
}

/** `notes.db.get` */
export interface NotesDbInfo {
	id: string;
	rev: number;
	schema: DbSchema;
	stats: DbStats;
	/** Somebody wrote into the database's own page (with an older neod): show it below the table. */
	hasText: boolean;
	/** The server's zone: every day and time of a database is shown, typed and counted in it. */
	timeZone: string;
	/** What the server is called on screen. */
	serverName?: string;
}

export interface NotesDbGroupInfo {
	/** As `DbGroup.key`. */
	key: string | null;
	label: string;
	count: number;
	/** Only with `perGroup` or `groupKey`: how many of `entries` are of this group, in the order of the groups. */
	shown?: number;
	/** Only with `perGroup` or `groupKey`: the cursor for more of this group, or null. */
	next?: string | null;
}

/** `notes.db.entries` */
export interface NotesDbPage {
	rev: number;
	/** With a grouping: the entries of the first group, then of the next; one with several choices is in each of them. */
	entries: DbEntry[];
	/** Entries that match, each counted once. */
	total: number;
	/** The cursor of the next page, or null. */
	next: string | null;
	/** By column reference, for the view's `sums`, over all matching entries. */
	sums: Record<string, number>;
	/** Only with a grouping: every group in order. The counts (or `shown`) say where one ends in the list. */
	groups?: NotesDbGroupInfo[];
	/** Only with `group: "due"`: the day that counts as today, and the server's time zone that says so. */
	day?: string;
	timeZone?: string;
	/** Only with `group: "due"`: the server's present moment (epoch milliseconds), by which the groups were made. */
	now?: number;
}

/** `notes.db.range` */
export interface NotesDbRange {
	rev: number;
	/** The entries with a date that touches the range, by date. */
	entries: DbEntry[];
	/** There are more than `limit`. */
	more: boolean;
	/** Entries that match and have no date in the column. */
	undated: number;
	/** The first of those, in their own order; only when asked for. */
	without?: DbEntry[];
	/** The server's present moment (epoch milliseconds). */
	now: number;
	/** Today, and the server's time zone: the days of instants are counted in it. */
	day: string;
	timeZone: string;
}

export interface NotesDbTodo {
	databaseId: string;
	/** The title of the list. */
	list: string;
	entryId: string;
	title: string;
	due: DbDateValue;
	/** Days from the day it was due (its end) to today; 0 unless it is overdue by days. */
	overdueDays: number;
	/** The entry's page, when it has one that is not in the trash. */
	pageId: string | null;
	/** What the cell of the list's reminder column holds: for the bell and repeat signs. */
	reminder?: DbReminderValue;
}

/** `notes.db.todos`: over all to-do lists, what is not done and has a date. */
export interface NotesDbTodos {
	day: string;
	timeZone: string;
	/** Every list that has both "done" and "due". */
	lists: { id: string; title: string }[];
	/** The first 50 of each, the earliest first. */
	overdue: NotesDbTodo[];
	today: NotesDbTodo[];
	week: NotesDbTodo[];
	/** All of them. */
	counts: { overdue: number; today: number; week: number };
	/** The server's present moment (epoch milliseconds). */
	now: number;
	/** From this moment on the answer is another one without any change: midnight, or a time of today that has passed. */
	nextChange: number;
	/** The list `quickAdd` adds to when none is named; null: it makes one. */
	addsTo: { id: string; title: string } | null;
}

/** `notes.db.quickAdd`: as `change`, and where it went. */
export interface NotesDbQuickAdded extends NotesDbApplied {
	databaseId: string;
	/** The title of the list. */
	list: string;
	entryId: string;
	/** The list was made by this request. */
	newList: boolean;
}

/** `notes.db.fromList` */
export interface NotesDbFromListResult {
	id: string;
	viewId: string;
	/** The revision as made: the database was not changed since while it is still this. */
	rev: number;
	/** The database and its pages are untouched while this stays the same (`notes.db.discardList`). */
	stamp: string;
}

/** `notes.db.change`. The procedure is not called `apply`: tRPC reserves that name. */
export interface NotesDbApplied {
	rev: number;
	/** To undo: send these with `undo: true`. */
	inverses: DbCommand[];
	/** Only with `undo`: what was left alone. */
	skipped: DbSkipped[];
	/** The entries the request changed, as they are now. */
	entries: DbEntry[];
	/** Entries the request named or changed that are not there at all any more. */
	gone: string[];
	/** Repeating entries the request ticked. The next ones are in `entries`, and `inverses` take them back too. */
	repeated?: NotesDbRepeated[];
	/** The own order got new keys: for commands kept that name old ones (`renumberCommands`). */
	renumbered?: DbRenumbered;
	/** Only when the columns, views or roles changed. */
	schema?: DbSchema;
	/** Too many entries changed to send them: `entries` is empty, read anew. */
	reload?: true;
	/**
	 * Only with `undo` or a restore: so many values of entries are not shown any more (their column or choice went). The
	 * history keeps the columns as they were, and restoring those shows them again.
	 */
	hidden?: number;
	/**
	 * Entries deleted for good whose pages could not be deleted with them (their files cannot be reached): so many pages are
	 * still in the trash.
	 */
	pagesKept?: number;
}

/**
 * `notes.db.history.restoreVersion`. `inverses` is empty: it is undone by restoring `keptId`, so that the columns are never
 * sent from the device.
 */
export interface NotesDbRestored extends NotesDbApplied {
	/** The version that holds the columns and views as they were before the restore. */
	keptId: string;
	schemaHash: string;
}

/** `notes.db.planType`. To do it: apply `{ op: "column.changeType", column, to }`. */
export interface NotesDbTypePlan {
	/** The first 100 entries that lose something. */
	lost: TypeLoss[];
	lostCount: number;
	/** How many entries have a value in the column. */
	filled: number;
	/** The new column, with the choices made from the values. */
	to: DbColumn;
}

/** What `notes.db.watch` sends. */
export type NotesDbEvent =
	| {
			rev: number;
			/** The request that made the change, or null when it was none (an entry's page, a rename). */
			commandId: string | null;
			/** The name of the device, if known. */
			device: string | null;
			schema?: DbSchema;
			entries: DbEntry[];
			/** Entries that are not there at all any more. */
			gone: string[];
			renumbered?: DbRenumbered;
	  }
	/** Something was missed, or too much changed to send: read anew. */
	| { reset: true };

export type NotesDbVersionReason = "edit" | "deletion" | "restore";

export interface NotesDbVersionInfo {
	id: string;
	/** When these columns and views were last changed. */
	at: number;
	device: string | null;
	reason: NotesDbVersionReason;
	name: string | null;
	/** Bytes as JSON. */
	size: number;
}

export interface NotesDbVersionContent extends NotesDbVersionInfo {
	schema: DbSchema;
}

/** One line of an entry's history. */
export interface NotesDbEntryChange {
	seq: number;
	at: number;
	device: string | null;
	/** A column id, "title", "deleted" or "entry". */
	field: string;
	before: JsonValue;
	after: JsonValue;
}

/** `notes.db.history.deleted`: newest deletion first. */
export interface NotesDbDeletedPage {
	entries: DbEntry[];
	next: string | null;
}

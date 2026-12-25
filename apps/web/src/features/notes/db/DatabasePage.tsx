// The page of a database below its title: the views, the table and the editor of the cell that is open.
import {
	asDate,
	type DbColumn,
	type DbCommand,
	type DbEntry,
	type DbFilter,
	type DbSchema,
	type DbSort,
	type DbView,
	dayOfInstant,
	dbDone,
	dbDueColumn,
	dbReminderColumn,
	isDone,
	type JsonValue,
	NOTES_DB_LIMITS,
	type NoteNode,
	orderBetween,
	TITLE_COLUMN,
} from "@neo/shared";
import {
	type FocusEvent,
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Menu } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { type ToastHandle, useToast } from "@/components/ui/toast";
import { useIsDesktop } from "@/lib/hooks";
import type { CollabState, SocketLike } from "../editor/collab";
import { staleWords, ThingsProvider, useStaleSince } from "../things/react";
import { chosenFrom, statusChoices } from "../things/source";
import { BlockBar, type DbPlace } from "./BlockBar";
import { CellEditor, type EditorGuard } from "./CellEditor";
import { CellPopup } from "./CellPopup";
import { rawCell } from "./CellValue";
import { ChangesList } from "./ChangesList";
import { ChoicesPanel } from "./ChoicesPanel";
import { type ColumnMode, ColumnPanel } from "./ColumnPanel";
import {
	addColumn,
	columnPlace,
	goneMessage,
	hiddenPatch,
	movePatch,
	widthPatch,
} from "./columns";
import { type CellRef, cellKey, DbTable, type Foot } from "./DbTable";
import { waitingEntries } from "./drafts";
import { EntryPage } from "./EntryPage";
import { EntryPanel } from "./EntryPanel";
import { focusSoon } from "./focus-soon";
import { HistoryDialog, type HistoryView } from "./HistoryDialog";
import { newDbId } from "./ids";
import { forgetTyped, keptIn, whyGone } from "./kept";
import {
	OFFERED_TYPES,
	orderedColumns,
	sumChoices,
	titleColumn,
	typeInfo,
	viewColumns,
} from "./model";
import { OwnText } from "./OwnText";
import { plainError } from "./plain-error";
import { Chips, FilterPanel, RowPanel, SortPanel } from "./QueryPanels";
import { copyView, moveBlocked, moveSort, newViewName, prefill } from "./query";
import { ReminderEditor } from "./ReminderEditor";
import { repeatedWords } from "./repeated";
import { sayLost } from "./say-unsaved";
import type { DbSnapshot } from "./store";
import { PART } from "./store";
import { TypeChangeDialog } from "./TypeChangeDialog";
import type { Leave } from "./typed-name";
import { useDbStore } from "./useDbStore";
import { ViewPanel } from "./ViewPanel";
import { BoardView } from "./views/BoardView";
import { boardColumn, statusColumn } from "./views/board-model";
import { CalendarView } from "./views/CalendarView";
import { calendarPlace } from "./views/calendar-focus";
import { firstDayOf } from "./views/calendar-model";
import { GroupChooser } from "./views/GroupChooser";
import { stepOrder } from "./views/step-order";
import { TodoView } from "./views/TodoView";
import { reminderCommands } from "./views/todo-model";
import "./db.css";

const NEW_TITLE = "New entry";
const PHONE_TITLE_WIDTH = 190;
const WIDTH_STEP = 20;
const OFFLINE =
	"You are offline. Nothing can be changed until the connection is back.";
const VIEW_ICONS: Record<string, IconName> = {
	table: "table",
	board: "kanban",
	calendar: "calendar",
	todo: "list-todo",
};

/** What is open for a column, with the columns as they were when it was opened. */
type ColumnRefTo = { column: string; before: DbSchema };

/** One of the other popups, at the button that opened it. */
type Popup = { anchor: HTMLElement } & (
	| { kind: "filter"; view: string; start?: string }
	| { kind: "sort"; view: string }
	| { kind: "view"; view: DbView; mode: "menu" | "rename" }
	| { kind: "row"; entry: string; title: string }
	| { kind: "sum"; column: string; before: DbSchema }
	/** The column of a board: of this view, or of a new one. */
	| { kind: "group"; view: string | null }
	| { kind: "choices"; column: string; option: string }
);

/** The entry in the panel. */
type Panel = {
	/** Null while it is looked for, or when there is none. */
	entry: string | null;
	gone: boolean;
	/** The cell it was opened from. */
	opener: CellRef | null;
	/** The page whose address opened it. */
	from?: string;
	/** Opened by an address, which then names whatever the panel shows. */
	follows?: boolean;
	/** Opened by an address that names this entry; gone once the panel goes elsewhere. */
	link?: string;
};

/** A cell of the table, or the same value in the panel. */
type Editing = CellRef & { panel?: boolean };

const NO_PAGES: ReadonlySet<string> = new Set();

/** Offline, what neod said last stays on the screen: this says how old it is. */
function StaleStatus() {
	const since = useStaleSince();
	return since === null ? null : <> {staleWords(since)}.</>;
}

/** The column, or what it was before another device took it away. */
function lastSeen(schema: DbSchema, at: ColumnRefTo): DbColumn | undefined {
	const find = (s: DbSchema) =>
		at.column === TITLE_COLUMN
			? titleColumn(s)
			: s.columns.find((c) => c.id === at.column);
	return find(schema) ?? find(at.before);
}

export function DatabasePage({
	id,
	name = "Database",
	pages,
	readOnly,
	onLive,
	now = Date.now,
	linked,
	onLinkedClose,
	onLinkedMove,
	linkedEntry,
	onEntryLinkEnd,
	onTreeChanged,
	trashedPages = NO_PAGES,
	createSocket,
	place,
	history = null,
	onHistory,
	pageTags,
}: {
	/** The block of a note that shows it; without it, this is the database's own page. */
	place?: DbPlace;
	/** The note id of the database. */
	id: string;
	name?: string;
	/** The pages a page column may point to. */
	pages: readonly NoteNode[];
	readOnly: boolean;
	/** For the status line. */
	onLive?: (state: CollabState) => void;
	now?: () => number;
	/** An entry's page named by the address: its entry is opened in the panel. */
	linked?: { pageId: string; title: string };
	/** An entry named by the address: it is opened in the panel. */
	linkedEntry?: string;
	/** The panel closed or shows another entry: the address names it no more. */
	onEntryLinkEnd?: () => void;
	/** The panel that the address opened was closed. */
	onLinkedClose?: () => void;
	/** The panel shows another entry: the address names its page, if it can. False when it names the database. */
	onLinkedMove?: (pageId: string | null) => boolean;
	/** Pages of entries changed: the list of notes is read again. */
	onTreeChanged?: () => void;
	/** Pages that are in the trash. */
	trashedPages?: ReadonlySet<string>;
	/** Replaces the browser WebSocket of an entry's page (tests). */
	createSocket?: (url: string) => SocketLike;
	/** The history that is asked for (the page's menu). */
	history?: HistoryView | null;
	onHistory?: (view: HistoryView | null) => void;
	/** The tags of an entry's page, to show and change. */
	pageTags?: (pageId: string, disabled: boolean) => ReactNode;
}) {
	const [store, db] = useDbStore(
		id,
		place && {
			key: place.key,
			viewId: place.viewId,
			extra: place.extra,
		},
	);
	const toast = useToast();
	const root = useRef<HTMLDivElement>(null);
	const [editing, setEditing] = useState<Editing | null>(null);
	const [panel, setPanel] = useState<Panel | null>(null);
	const [wide, setWide] = useState(false);
	/** The entry whose page's version history is open. */
	const [pastOf, setPastOf] = useState<string | null>(null);
	// Another entry, or none, closes it.
	if (pastOf !== null && pastOf !== panel?.entry) setPastOf(null);
	const past = pastOf !== null && pastOf === panel?.entry;
	/** Entries whose typed text is not in their page yet. */
	// Also from before, so that it is sent now.
	const [pending, setPending] = useState<readonly string[]>(() =>
		waitingEntries(id),
	);
	const panelRef = useRef<HTMLDivElement>(null);
	const treeChanged = useRef(onTreeChanged);
	treeChanged.current = onTreeChanged;
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const leave = useRef<EditorGuard | null>(null);
	const saved = useRef<ToastHandle | null>(null);
	/** What the toast of a change says, by its list of commands. */
	const words = useRef(new WeakMap<readonly DbCommand[], string>());
	/** What each column looked like when last there, for an editor whose column goes. */
	const seen = useRef(new Map<string, DbColumn>());
	const [menu, setMenu] = useState<(ColumnRefTo & { mode: ColumnMode }) | null>(
		null,
	);
	const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
	const [said, setSaid] = useState("");
	const [removing, setRemoving] = useState<ColumnRefTo | null>(null);
	const [retype, setRetype] = useState<(ColumnRefTo & { to: string }) | null>(
		null,
	);
	const menuLeave = useRef<Leave | null>(null);
	const [popup, setPopup] = useState<Popup | null>(null);
	const popupLeave = useRef<Leave | null>(null);
	const [searching, setSearching] = useState(false);
	const [deletingView, setDeletingView] = useState<DbView | null>(null);
	const filterButton = useRef<HTMLButtonElement>(null);
	const viewButton = useRef<HTMLButtonElement>(null);
	const locked = readOnly || !db.online;
	store.setReadOnly(readOnly);

	const toHistory = useRef(onHistory);
	toHistory.current = onHistory;
	useEffect(() => {
		store.setHandlers({
			// Into the trash or back: the list of notes knows which.
			onReset: () => treeChanged.current?.(),
			onMessage: (message) => toast(message, { kind: "error" }),
			onHidden: (count) =>
				toast(
					`Undone. ${count.toLocaleString("en-GB")} ${count === 1 ? "value typed since is" : "values typed since are"} kept in the history.`,
					{
						kind: "info",
						action: {
							label: "Show history",
							onClick: () => toHistory.current?.("versions"),
						},
					},
				),
			onSaved: (commands, repeated) => {
				const next = repeatedWords(repeated, store.getSnapshot().timeZone);
				let message = next ?? words.current.get(commands);
				const added = commands.find((c) => c.op === "entry.add");
				const set = commands.find((c) => c.op === "entry.set");
				// The page of an entry carries its title, and goes to the trash with it.
				if (
					commands.some(
						(c) =>
							c.op === "entry.delete" ||
							c.op === "entry.restore" ||
							(c.op === "entry.set" && c.column === TITLE_COLUMN),
					)
				)
					treeChanged.current?.();
				if (added && !next) message = "Entry added";
				else if (set && !message) {
					const title =
						store.getSnapshot().entry(set.entry)?.title ?? "the entry";
					// A very long title would cover half a phone.
					message = `Saved: ${title.length > 60 ? `${title.slice(0, 60)}…` : title}`;
				}
				if (!message) return;
				saved.current?.dismiss();
				// What is deleted for good does not come back.
				const final = commands.some((c) => c.op === "entry.purge");
				saved.current = toast(message, {
					kind: "success",
					action: final
						? undefined
						: { label: "Undo", onClick: () => store.undo() },
				});
			},
		});
	}, [store, toast]);

	useEffect(() => {
		onLive?.(db.online ? "synced" : "offline");
	}, [db.online, onLive]);

	// The server's day, by its clock.
	const today = dayOfInstant(now() + db.skew, db.timeZone);
	const view = db.schema?.views.find((v) => v.id === db.viewId);
	const desktop = useIsDesktop();
	const columns = useMemo(
		() =>
			(db.schema ? viewColumns(db.schema, view) : []).map((c) =>
				// 390 px has to show more than the names.
				c.isTitle && !desktop
					? { ...c, width: Math.min(c.width, PHONE_TITLE_WIDTH) }
					: c,
			),
		[db.schema, view, desktop],
	);
	const context = useMemo(
		() =>
			db.schema && {
				schema: db.schema,
				today,
				timeZone: db.timeZone,
				pageTitle: (page: string) => pages.find((p) => p.id === page)?.title,
			},
		[db.schema, today, db.timeZone, pages],
	);

	const cellElement = useCallback(
		(ref: CellRef) =>
			root.current?.querySelector<HTMLElement>(
				`[data-cell="${cellKey(ref)}"]`,
			) ?? null,
		[],
	);

	const fieldElement = useCallback(
		(column: string) =>
			panelRef.current?.querySelector<HTMLElement>(
				`[data-field="${column}"]`,
			) ?? null,
		[],
	);
	const editedElement = useCallback(
		(ref: Editing) => (ref.panel ? fieldElement(ref.column) : cellElement(ref)),
		[cellElement, fieldElement],
	);

	useLayoutEffect(() => {
		setAnchor(editing ? editedElement(editing) : null);
	}, [editing, editedElement]);

	const headElement = useCallback(
		(column: string) => cellElement({ entry: "", column }),
		[cellElement],
	);
	// A line of a to-do list that moves to another group is drawn anew: its editor goes with it.
	useLayoutEffect(() => {
		if (!editing || !anchor || anchor.isConnected) return;
		const now = editedElement(editing);
		if (now) setAnchor(now);
	});

	// A column that is gone or hidden has no header: the popup stays by the database.
	// biome-ignore lint/correctness/useExhaustiveDependencies: looked for again when the columns or the view change
	useLayoutEffect(() => {
		setMenuAnchor(menu ? (headElement(menu.column) ?? root.current) : null);
	}, [menu, headElement, db.schema, view]);

	/** A header's focus back, after the popup or dialog has gone; the database's, if the column has. */
	const toHead = (column: string) =>
		focusSoon(() => headElement(column) ?? root.current);
	/** What the "+" of the views opens once its menu has closed. */
	const afterAdd = useRef<(() => void) | null>(null);
	/** Set when a type was picked from the "+", whose menu then leaves the focus to the new column's name. */
	const adding = useRef(false);

	/** A change of the columns or choices. It takes the place of the last one's toast, whose Undo would now mean this. */
	const change = (commands: DbCommand[], message?: string): boolean => {
		if (message) words.current.set(commands, message);
		if (!store.send(commands)) return false;
		saved.current?.dismiss();
		return true;
	};

	/** The same, with the words for the toast taken from what the commands do. */
	const changeColumns = (commands: DbCommand[]): boolean => {
		const first = commands[0];
		let message: string | undefined;
		if (first?.op === "option.delete") {
			const name = store
				.getSnapshot()
				.schema?.columns.find((c) => c.id === first.column)
				?.options?.find((o) => o.id === first.option)?.name;
			message = `Deleted the choice “${name}”`;
		}
		return change(commands, message);
	};

	const changeView = (patch: Record<string, unknown>, message?: string) =>
		view
			? change([{ op: "view.change", view: view.id, patch }], message)
			: false;

	/** False while a typed name is not taken: nothing else opens over it, or in its place. */
	const settleNames = () =>
		!(menu && menuLeave.current?.() === false) &&
		!(popup && popupLeave.current?.() === false);

	const openColumn = (column: string, mode: ColumnMode = "menu") => {
		const schema = store.getSnapshot().schema;
		if (!schema || !settle() || !settleNames()) return;
		menuLeave.current = null;
		setSaid("");
		setMenu({ column, mode, before: schema });
	};

	const closeColumn = (refocus: boolean) => {
		const column = menu?.column;
		menuLeave.current = null;
		setMenu(null);
		if (column && refocus) toHead(column);
	};

	const filter = db.query.filter ?? view?.filter;
	const sorts = db.query.sorts ?? view?.sorts;

	/** Saved with the view by who may change it; otherwise one's own, on this device only. */
	const setFilter = (next: DbFilter | undefined) => {
		if (readOnly)
			store.setQuery({ filter: next ?? { match: "all", conditions: [] } });
		else changeView({ filter: next ?? null });
	};
	const setSorts = (next: DbSort[] | undefined) => {
		if (readOnly) store.setQuery({ sorts: next ?? [] });
		else changeView({ sorts: next ?? null });
	};

	const sumOf = (column: string) =>
		view?.sums?.[column] ?? (column === TITLE_COLUMN ? "count" : "none");
	const setSum = (column: string, fn: string) => {
		const sums = { ...view?.sums };
		if (fn === "none" && column !== TITLE_COLUMN) delete sums[column];
		else sums[column] = fn;
		changeView({ sums: Object.keys(sums).length ? sums : null });
	};

	const openPopup = (next: Popup) => {
		if (!settle() || !settleNames()) return;
		popupLeave.current = null;
		setPopup(next);
	};
	const closePopup = () => {
		const anchor = popup?.anchor;
		popupLeave.current = null;
		setPopup(null);
		setTimeout(() => {
			if (anchor?.isConnected) anchor.focus();
			else root.current?.focus();
		}, 0);
	};

	const openFilter = (start?: string) => {
		if (place && !place.onExtra) return;
		const anchor = filterButton.current ?? root.current;
		if (anchor && view)
			openPopup({ kind: "filter", anchor, view: view.id, start });
	};

	const showView = (id: string) => {
		setSearching(false);
		store.setQuery({ viewId: id });
		place?.onView?.(id);
	};
	/** Makes this view, or a new one, a board grouped by a column; `added` is made with it. */
	const groupBy = (at: string | null, column: string, added?: DbColumn) => {
		if (!db.schema) return;
		const commands: DbCommand[] = added
			? [{ op: "column.add", column: added }]
			: [];
		if (at !== null) {
			commands.push({
				op: "view.change",
				view: at,
				patch: { kind: "board", groupBy: column, collapsed: null },
			});
			const name =
				added?.name ?? db.schema.columns.find((c) => c.id === column)?.name;
			const was = db.schema.views.find((v) => v.id === at)?.kind;
			change(
				commands,
				was === "board" ? `Grouped by ${name}` : "The view is a board",
			);
			return;
		}
		const id = newDbId();
		const name = newViewName(db.schema.views, "Board");
		commands.push({
			op: "view.add",
			view: { id, name, kind: "board", groupBy: column },
		});
		if (change(commands, "View added")) showView(id);
	};
	const groupByStatus = (at: string | null) => {
		if (!db.schema) return;
		const column = statusColumn(db.schema, newDbId);
		groupBy(at, column.id, column);
	};
	/** A table or a to-do list groups by nothing of its own. Filter, sorts and widths are the view's and stay. */
	const changeKind = (at: string, kind: "table" | "todo" | "calendar") => {
		closePopup();
		change(
			[
				{
					op: "view.change",
					view: at,
					patch: {
						kind,
						groupBy: null,
						collapsed: null,
						hideEmptyGroups: null,
					},
				},
			],
			`The view is a ${kind === "todo" ? "to-do list" : kind}`,
		);
	};
	/** Without the columns it needs the list asks for them itself. */
	const addTodo = () => {
		if (!db.schema) return;
		const id = newDbId();
		const name = newViewName(db.schema.views, "To do");
		const view: DbView = { id, name, kind: "todo" };
		if (change([{ op: "view.add", view }], "View added")) showView(id);
	};
	/** Without a date column the calendar asks for one itself. */
	const addCalendar = () => {
		if (!db.schema) return;
		const id = newDbId();
		const name = newViewName(db.schema.views, "Calendar");
		const view: DbView = { id, name, kind: "calendar" };
		if (change([{ op: "view.add", view }], "View added")) showView(id);
	};
	/** After a menu or popup has closed, at the button of the views. */
	const askGroup = (at: string | null) =>
		setTimeout(() => {
			const anchor = viewButton.current ?? root.current;
			if (anchor) openPopup({ kind: "group", anchor, view: at });
		}, 0);

	const addView = () => {
		if (!db.schema) return;
		const id = newDbId();
		const added: DbView = {
			id,
			name: newViewName(db.schema.views, "Table"),
			kind: "table",
		};
		if (!change([{ op: "view.add", view: added }], "View added")) return;
		showView(id);
		setTimeout(() => {
			const anchor = viewButton.current;
			if (anchor)
				openPopup({ kind: "view", anchor, view: added, mode: "rename" });
		}, 0);
	};

	const moveEntry = (id: string, to: number) => {
		const now = store.getSnapshot();
		const blocked = db.schema && moveBlocked(db.schema, view, sorts);
		if (blocked) {
			toast(blocked, { kind: "warn" });
			return;
		}
		const sort = moveSort(now.rows, id, to, now.hasMore);
		if (sort === null) {
			if (now.hasMore && to === now.rows.length - 1)
				toast("Load more entries first to move it further.", { kind: "info" });
			return;
		}
		if (change([{ op: "entry.move", entry: id, sort }]))
			setSaid(
				`${now.entry(id)?.title} is now ${to + 1} of ${now.total.toLocaleString("en-GB")}.`,
			);
	};

	const newColumn = (type: string) => {
		if (!db.schema) return;
		const column = addColumn(db.schema, type, newDbId);
		if (change([{ op: "column.add", column }], "Column added"))
			openColumn(column.id, "rename");
	};

	/** Saves what is typed in an editor that is open, and closes it. False: it stays, with the keyboard back in it. */
	const settle = (): boolean => {
		if (!editing) return true;
		if (leave.current && !leave.current.save()) {
			leave.current.focus();
			return false;
		}
		leave.current = null;
		setEditing(null);
		return true;
	};

	const open = (ref: Editing) => {
		// The second click of a double one: the keyboard goes back into the editor.
		const again =
			editing &&
			cellKey(editing) === cellKey(ref) &&
			!!editing.panel === !!ref.panel;
		if (again) {
			leave.current?.focus();
			return;
		}
		if (!settle() || !settleNames()) return;
		store.pin(ref.entry);
		leave.current = null;
		setEditing(ref);
	};

	const close = (refocus: boolean) => {
		const ref = editing;
		leave.current = null;
		setEditing(null);
		// The entry in the panel stays at hand.
		store.pin(panel?.entry ?? null);
		// After the popup has gone.
		if (ref && refocus) focusSoon(() => editedElement(ref));
	};

	const showEntry = (entry: string, next: Omit<Panel, "entry" | "gone">) => {
		if (!settle()) return;
		store.pin(entry);
		void store.show(entry);
		setPanel({ entry, gone: false, ...next });
	};

	const takeForReminders = (column: string) =>
		change(
			[{ op: "role.set", role: "reminder", value: { column } }],
			"Reminders now go by this column",
		);

	// On a phone the next screen would lie under the panel.
	const leaveForElsewhere = () => {
		setEditing(null);
		closePanel(false);
	};

	/** The title cell of a row, or else the database. */
	const toRow = (opener: CellRef | null, row: number) =>
		focusSoon(() => {
			const rows = store.getSnapshot().rows;
			const at = rows[Math.min(row, rows.length - 1)];
			const entry = opener && store.getSnapshot().entry(opener.entry);
			const cell =
				(opener && cellElement(opener)) ??
				calendarPlace(
					root.current,
					opener?.entry,
					entry && view?.dateBy
						? firstDayOf(entry, view.dateBy, db.timeZone)
						: undefined,
				) ??
				(at && cellElement({ entry: at.id, column: TITLE_COLUMN }));
			return cell ?? root.current;
		});

	const closePanel = (back = true) => {
		const at = panel;
		if (!settle()) return;
		setPanel(null);
		setWide(false);
		store.pin(null);
		if (at?.follows) onLinkedClose?.();
		if (back) toRow(at?.opener ?? null, 0);
	};

	/** Where the panel's entry stands among what next and previous go through. */
	const stepsAt = (now: DbSnapshot) =>
		panel?.entry && now.schema && context
			? stepOrder({
					store,
					db: now,
					schema: now.schema,
					view,
					sorts,
					context,
					entry: panel.entry,
				})
			: undefined;
	const steps = stepsAt(db);
	const step = async (by: 1 | -1) => {
		// Before the address names another entry.
		if (!panel || !steps || steps.at < 0 || !settle()) return;
		if (by === 1) await steps.more?.();
		const now = stepsAt(store.getSnapshot());
		if (!now || now.at < 0) return;
		const next = now.list[now.at + by];
		if (!next) return;
		const { opener, follows } = panel;
		const named = follows && onLinkedMove?.(next.pageId) && next.pageId;
		showEntry(next.id, { opener, follows, from: named || undefined });
	};

	const deleteEntry = () => {
		if (!panel?.entry) return;
		const { entry, follows } = panel;
		if (!settle()) return;
		store.pin(null);
		if (!change([{ op: "entry.delete", entry, at: now() }], "Entry deleted"))
			return;
		setPanel(null);
		setWide(false);
		if (follows) onLinkedClose?.();
		// The row is gone: the one that takes its place.
		toRow(
			null,
			db.rows.findIndex((e) => e.id === entry),
		);
	};

	const shown = useRef(panel);
	shown.current = panel;
	// An address that names an entry's page opens that entry; leaving the address closes what it opened.
	const linkedPage = linked?.pageId;
	const ready = db.status === "ready";
	useEffect(() => {
		if (!linkedPage) {
			setPanel((now) => (now?.from ? null : now));
			return;
		}
		if (!ready) return;
		// The panel went there itself (next, previous).
		if (shown.current?.from === linkedPage && shown.current.entry) return;
		let stale = false;
		const none = {
			entry: null,
			opener: null,
			from: linkedPage,
			follows: true,
		};
		setPanel({ ...none, gone: false });
		store.findByPage(linkedPage).then(
			(found) => {
				if (stale) return;
				if (found === null) {
					setPanel({ ...none, gone: true });
					return;
				}
				store.pin(found);
				// Only while the panel still waits for it.
				setPanel((now) =>
					now?.from === linkedPage
						? { ...none, entry: found, gone: false }
						: now,
				);
			},
			(error) => {
				if (stale) return;
				setPanel(null);
				toast(plainError(error), { kind: "error" });
			},
		);
		return () => {
			stale = true;
		};
	}, [linkedPage, ready, store, toast]);

	// An address that names an entry opens it; leaving that address closes what it opened.
	const followed = useRef<string | null>(null);
	const settleNow = useRef(settle);
	settleNow.current = settle;
	useEffect(() => {
		if (!linkedEntry) {
			followed.current = null;
			setPanel((now) => (now?.link ? null : now));
			return;
		}
		if (!ready || !settleNow.current()) return;
		followed.current = linkedEntry;
		const none = { opener: null, link: linkedEntry };
		setPanel({ ...none, entry: null, gone: false });
		store.pin(linkedEntry);
		void store.show(linkedEntry).then((there) => {
			// Only while the panel still waits for it.
			setPanel((now) =>
				now?.link === linkedEntry
					? { ...none, entry: there ? linkedEntry : null, gone: !there }
					: now,
			);
		});
	}, [linkedEntry, ready, store]);
	const endLink = useRef(onEntryLinkEnd);
	endLink.current = onEntryLinkEnd;
	useEffect(() => {
		if (!followed.current || panel?.link === followed.current) return;
		followed.current = null;
		endLink.current?.();
	}, [panel]);

	const setWaiting = useCallback((entry: string, waiting: boolean) => {
		setPending((now) => {
			if (now.includes(entry) === waiting) return now;
			return waiting ? [...now, entry] : now.filter((id) => id !== entry);
		});
	}, []);

	// The entries of text from before are read, whether the view shows them or not.
	useEffect(() => {
		if (!ready) return;
		for (const entry of waitingEntries(id)) void store.show(entry);
		// Also those with something typed and kept: whether they are still there.
		for (const [, typed] of keptIn(id))
			if (typed.entry) void store.show(typed.entry);
	}, [ready, id, store]);

	// Kept text whose place is gone would be asked about on every reload, with no field left to save it from.
	useEffect(() => {
		if (!db.schema || db.status !== "ready") return;
		for (const [key, typed] of keptIn(id)) {
			const why = whyGone(typed, db.schema, db);
			if (!why) {
				// One that left the view is read, to learn whether it was deleted.
				if (typed.entry && !db.entry(typed.entry)) void store.show(typed.entry);
				continue;
			}
			forgetTyped(key);
			sayLost(
				toast,
				typed.what,
				why,
				typed.type === "date" || typed.type === "reminder"
					? undefined
					: typed.text,
			);
		}
	}, [db, id, store, toast]);

	const set = (
		ref: CellRef,
		value: unknown,
		refused?: (message: string) => void,
	) =>
		store.send(
			[
				{
					op: "entry.set",
					entry: ref.entry,
					column: ref.column,
					value: value ?? null,
				},
			],
			refused &&
				((result) => {
					if (!result.ok) refused(result.message);
				}),
		);

	// The panel went to another entry, or away, by the address: the editor of its field goes too, and keeps what was typed.
	const panelEntry = panel?.entry ?? null;
	useEffect(() => {
		setEditing((now) => (now?.panel && now.entry !== panelEntry ? null : now));
	}, [panelEntry]);

	/** A new entry with the values that keep it in what is shown, and these over them. */
	const newEntry = (
		title: string,
		values: Record<string, JsonValue> = {},
	): string | null => {
		const last = db.rows.reduce<string | null>(
			(max, e) => (max === null || e.sort > max ? e.sort : max),
			null,
		);
		const entryId = newDbId();
		const added = store.send([
			{
				op: "entry.add",
				entry: {
					id: entryId,
					title,
					values: db.schema
						? {
								...prefill(db.schema, filter, db.due?.day ?? today),
								// What the place shows is what the new entry has to be.
								...prefill(db.schema, place?.extra, db.due?.day ?? today),
								...values,
							}
						: {},
					// With entries not read yet, or filtered out, the last key is not known: one by the clock comes after all.
					sort:
						db.hasMore ||
						view?.kind === "calendar" ||
						filter?.conditions.length ||
						place?.extra?.conditions.length ||
						db.query.search
							? `y${now().toString(36).padStart(9, "0")}1`
							: orderBetween(last, null),
					createdAt: now(),
					deletedAt: null,
					pageId: null,
				},
			},
		]);
		if (!added) return null;
		store.hold(entryId);
		return entryId;
	};

	const addEntry = () => {
		// A calendar adds on a day.
		if (view?.kind === "calendar") {
			const add = root.current?.querySelector<HTMLElement>("[data-cal-new]");
			if (add) add.click();
			else toast("Choose a date column first.", { kind: "info" });
			return;
		}
		if (view?.kind === "board" && db.schema) {
			if (boardColumn(db.schema, view).problem) {
				toast("Choose a column to group by first.", { kind: "info" });
				return;
			}
		}
		// A to-do list has its own line for this.
		if (view?.kind === "todo") {
			const at = root.current?.querySelector<HTMLElement>(
				"[data-todo-new], [data-todo-open]",
			);
			if (!at) toast("Choose the columns of the list first.", { kind: "info" });
			else if (at.matches("[data-todo-open]")) at.click();
			else at.focus();
			return;
		}
		if (!settle()) return;
		const entryId = newEntry(NEW_TITLE);
		if (entryId) open({ entry: entryId, column: TITLE_COLUMN });
	};

	const tick = (entry: DbEntry, done: boolean) => {
		const commands = store.tick(entry.id, done);
		if (!commands) return;
		// Its "Undo" would take back this tick, not what it names.
		saved.current?.dismiss();
		const title =
			entry.title.length > 60 ? `${entry.title.slice(0, 60)}…` : entry.title;
		words.current.set(commands, `${done ? "Done" : "Not done"}: ${title}`);
	};

	/** Whether the text of an entry's page had the keyboard last: its undo is then the one that is meant. */
	const inText = useRef(false);
	const onFocus = (event: FocusEvent) => {
		const target = event.target as HTMLElement;
		// The panel itself takes the keyboard when empty space of it is clicked: nobody went anywhere.
		if (target !== panelRef.current)
			inText.current = !!target.closest("[data-slate-editor]");
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		// The text answers the key itself, from wherever it is (editor/undo-stays-outside.ts).
		if (event.target === panelRef.current && inText.current) return;
		// N: the line of a to-do list.
		if (
			event.key.toLowerCase() === "n" &&
			view?.kind === "todo" &&
			!(event.ctrlKey || event.metaKey || event.altKey) &&
			!(event.target as HTMLElement).matches(
				"textarea, select, input:not([type=checkbox]), [contenteditable=true] *, [contenteditable=true]",
			) &&
			event.currentTarget.contains(event.target as Node)
		) {
			event.preventDefault();
			addEntry();
			return;
		}
		if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
		// A text field has its own undo.
		const target = event.target as HTMLElement;
		if (
			event.defaultPrevented ||
			target.isContentEditable ||
			target.matches("textarea, input:not([type=checkbox])")
		)
			return;
		const key = event.key.toLowerCase();
		const redo = key === "y" || (key === "z" && event.shiftKey);
		if (!redo && key !== "z") return;
		event.preventDefault();
		if (redo) store.redo();
		else store.undo();
	};

	if (db.status === "error" && place)
		return (
			<div className="db-quiet">
				<p>
					<b>This database cannot be read</b>
					<span>{db.error}</span>
				</p>
				<Button onClick={() => void store.reload()} size="sm">
					Try again
				</Button>
			</div>
		);
	if (db.status === "error")
		return (
			<div className="db-state">
				<Banner
					action={<RetryButton onClick={() => void store.reload()} />}
					kind="error"
					title="Could not load the database"
				>
					{db.error}
				</Banner>
			</div>
		);
	if (!db.schema || !context || db.status === "loading")
		return (
			<div className="db-state">
				<Skeleton kind="rows" lines={6} />
			</div>
		);

	const schema = db.schema;
	for (const c of schema.columns) seen.current.set(c.id, c);
	const entry = editing ? db.entry(editing.entry) : undefined;
	const present =
		editing?.column === TITLE_COLUMN
			? titleColumn(schema)
			: schema.columns.find((c) => c.id === editing?.column);
	const column =
		present ?? (editing ? seen.current.get(editing.column) : undefined);
	const cellGone =
		editing && column && !present
			? goneMessage(
					{ ...schema, columns: [...seen.current.values()] },
					schema,
					editing.column,
				)
			: null;
	const entryGone =
		entry && (db.gone(entry.id) || entry.deletedAt !== null)
			? "This entry was deleted meanwhile."
			: null;
	// A status is never changed here, so being offline says nothing about it.
	const cellNotice =
		cellGone ??
		entryGone ??
		(db.online || column?.type === "status" ? null : OFFLINE);
	const menuColumn = menu && lastSeen(schema, menu);
	const removed = removing && lastSeen(schema, removing);
	const retyped = retype && lastSeen(schema, retype);
	const shownIds = columns.map((c) => c.id);
	const views = schema.views;
	const foot: Record<string, Foot> = {};
	for (const c of db.unread ? [] : columns) {
		const fn = sumOf(c.id);
		if (fn === "none") continue;
		foot[c.id] = {
			fn,
			// The count of what is shown comes with the entries.
			value: c.isTitle && fn === "count" ? db.total : db.sums[c.id],
		};
	}
	const searchOpen = searching || db.query.search !== "";
	const closeSearch = () => {
		setSearching(false);
		store.setQuery({ search: "" });
		focusSoon(() =>
			root.current?.querySelector<HTMLElement>(
				'[aria-label="Search in this database"]',
			),
		);
	};
	// The entry as it was last seen is good enough to keep typing into, should another device delete it now.
	const none = db.rows.length === 0 && db.settled;
	const empty = none && !db.query.search && (db.stats?.live ?? 0) === 0;
	const onlyHere = (place?.extra?.conditions.length ?? 0) > 0;
	const filtered = onlyHere || (filter?.conditions.length ?? 0) > 0;
	const nothing = none && !empty && (filtered || db.query.search !== "");
	const full = (db.stats?.live ?? 0) >= NOTES_DB_LIMITS.entries;
	const todo = view?.kind === "todo";

	/** What is said when there is nothing to show, below the table or the board. */
	const states = (
		<>
			{empty ? (
				<Empty
					actions={
						locked ? undefined : (
							<Button icon="plus" onClick={addEntry} variant="primary">
								New entry
							</Button>
						)
					}
					icon="table"
					text={`An entry is one ${view?.kind === "board" ? "card" : "line"} here, with a page of its own behind it.`}
					title="No entries yet"
				/>
			) : null}
			{db.unread ? (
				<Empty
					icon="table"
					text="They are shown when the connection is back."
					title="The entries of this view cannot be read without a connection"
				/>
			) : null}
			{nothing ? (
				<Empty
					actions={
						<>
							{filtered ? (
								<Button
									disabled={!db.online}
									onClick={() =>
										onlyHere && place
											? place.onExtra?.(undefined)
											: setFilter(undefined)
									}
								>
									Clear the filter
								</Button>
							) : null}
							{db.query.search ? (
								<Button onClick={closeSearch}>Clear the search</Button>
							) : null}
						</>
					}
					icon="search"
					title="Nothing matches"
				/>
			) : null}
		</>
	);

	const popupContent = () => {
		if (!popup) return null;
		const offline = db.online ? null : OFFLINE;
		if (popup.kind === "filter" || popup.kind === "sort") {
			const gone = views.some((v) => v.id === popup.view)
				? null
				: "This view was deleted meanwhile.";
			return popup.kind === "filter" ? (
				<FilterPanel
					blocked={gone ?? offline}
					change={place ? (next) => place.onExtra?.(next) : setFilter}
					filter={place ? place.extra : filter}
					leave={popupLeave}
					schema={schema}
					start={popup.start}
				/>
			) : (
				<SortPanel
					blocked={gone ?? offline}
					change={setSorts}
					schema={schema}
					sorts={sorts ?? []}
				/>
			);
		}
		if (popup.kind === "view") {
			const at = views.findIndex((v) => v.id === popup.view.id);
			const seenView = views[at] ?? popup.view;
			return (
				<ViewPanel
					at={at}
					blocked={at < 0 ? "This view was deleted meanwhile." : offline}
					close={closePopup}
					databaseId={id}
					copy={() => {
						const copy = copyView(views, seenView, newDbId());
						closePopup();
						if (
							change(
								[{ op: "view.add", view: copy, index: at + 1 }],
								"View copied",
							)
						)
							showView(copy.id);
					}}
					initial={popup.mode}
					leave={popupLeave}
					move={(step) => {
						if (
							change([{ op: "view.move", view: seenView.id, index: at + step }])
						)
							setSaid(
								`${seenView.name} is now view ${at + step + 1} of ${views.length}.`,
							);
					}}
					of={views.length}
					remove={() => {
						setPopup(null);
						setDeletingView(seenView);
					}}
					rename={(name) =>
						change([{ op: "view.change", view: seenView.id, patch: { name } }])
					}
					view={seenView}
					more={[
						...(seenView.kind === "todo" && !dbReminderColumn(schema)
							? [
									{
										icon: "bell" as const,
										label: "Add reminders and repeats",
										onClick: () => {
											closePopup();
											change(
												reminderCommands(schema, newDbId),
												"Reminders and repeats added",
											);
										},
									},
								]
							: []),
						...(seenView.kind === "board"
							? [
									{
										icon: "layers" as const,
										label: "Group by…",
										onClick: () => {
											setPopup(null);
											askGroup(seenView.id);
										},
									},
									{
										icon: seenView.hideEmptyGroups
											? ("eye" as const)
											: ("eye-off" as const),
										label: seenView.hideEmptyGroups
											? "Show empty groups"
											: "Hide empty groups",
										onClick: () => {
											closePopup();
											change([
												{
													op: "view.change",
													view: seenView.id,
													patch: {
														hideEmptyGroups: seenView.hideEmptyGroups
															? null
															: true,
													},
												},
											]);
										},
									},
								]
							: []),
						...(seenView.kind === "table"
							? []
							: [
									{
										icon: "table" as const,
										label: "Change to table",
										onClick: () => changeKind(seenView.id, "table"),
									},
								]),
						...(seenView.kind === "board"
							? []
							: [
									{
										icon: "kanban" as const,
										label: "Change to board…",
										onClick: () => {
											setPopup(null);
											askGroup(seenView.id);
										},
									},
								]),
						...(seenView.kind === "calendar"
							? []
							: [
									{
										icon: "calendar" as const,
										label: "Change to calendar",
										onClick: () => changeKind(seenView.id, "calendar"),
									},
								]),
						...(seenView.kind === "todo"
							? []
							: [
									{
										icon: "list-todo" as const,
										label: "Change to to-do list",
										onClick: () => changeKind(seenView.id, "todo"),
									},
								]),
					]}
				/>
			);
		}
		if (popup.kind === "row") {
			const at = db.rows.findIndex((e) => e.id === popup.entry);
			return (
				<RowPanel
					at={at}
					blocked={
						at < 0
							? "This entry is not shown any more."
							: (offline ?? moveBlocked(schema, view, sorts))
					}
					move={(to) => {
						closePopup();
						moveEntry(popup.entry, to);
					}}
					of={db.rows.length}
					title={popup.title}
				/>
			);
		}
		if (popup.kind === "group") {
			const to = popup.view;
			const at = views.find((v) => v.id === to);
			const choose = (act: () => void) => {
				closePopup();
				act();
			};
			return (
				<>
					<div className="menu-h">Group the board by</div>
					<GroupChooser
						blocked={
							popup.view !== null && !at
								? "This view was deleted meanwhile."
								: offline
						}
						current={at?.groupBy}
						onColumn={(column) => choose(() => groupBy(to, column))}
						onStatus={() => choose(() => groupByStatus(to))}
						schema={schema}
					/>
				</>
			);
		}
		if (popup.kind === "choices") {
			const column = schema.columns.find((c) => c.id === popup.column);
			const why = column ? offline : "This column was deleted meanwhile.";
			return (
				<>
					{why ? (
						<p className="err db-note" role="alert">
							{why}
						</p>
					) : null}
					{column ? (
						<ChoicesPanel
							blocked={why !== null}
							change={changeColumns}
							column={column}
							databaseId={id}
							leave={popupLeave}
							onDone={closePopup}
							start={popup.option}
						/>
					) : null}
				</>
			);
		}
		const column = lastSeen(schema, popup);
		if (!column) return null;
		const gone = goneMessage(popup.before, schema, popup.column);
		return (
			<>
				<div className="menu-h">Show below the column</div>
				{gone || offline ? (
					<p className="err db-note" role="alert">
						{gone ?? offline}
					</p>
				) : (
					[{ fn: "none", label: "Nothing" }, ...sumChoices(column.type)].map(
						({ fn, label }) => (
							<button
								aria-current={fn === sumOf(popup.column) || undefined}
								className="menu-item"
								data-autofocus={fn === sumOf(popup.column) || undefined}
								key={fn}
								onClick={() => {
									closePopup();
									setSum(popup.column, fn);
								}}
								type="button"
							>
								<span>{label}</span>
							</button>
						),
					)
				)}
			</>
		);
	};

	const page = (
		// biome-ignore lint/a11y/noStaticElementInteractions: undo and redo from anywhere inside the database
		<div
			className={place ? "db is-block" : "db"}
			onFocus={onFocus}
			onKeyDown={onKeyDown}
			ref={root}
			tabIndex={-1}
		>
			{db.online ? null : (
				<div className="db-offline">
					<Banner kind="warn" title="Offline">
						You can read this database. Changing it works again when the
						connection is back. Pages you have open can still be typed in.
						<StaleStatus />
					</Banner>
				</div>
			)}
			{place ? (
				<BlockBar
					filterRef={filterButton}
					name={name}
					online={db.online}
					onFilter={() => openFilter()}
					onSearch={() => (searchOpen ? closeSearch() : setSearching(true))}
					onView={showView}
					place={place}
					schema={schema}
					searchOpen={searchOpen}
					viewId={db.viewId}
					views={views}
				/>
			) : (
				<div className="db-bar">
					<div className="db-tabs">
						<div aria-label="Views" className="db-views" role="tablist">
							{views.map((v) => (
								<button
									aria-selected={v.id === db.viewId}
									className={v.id === db.viewId ? "tab is-active" : "tab"}
									key={v.id}
									onClick={() => showView(v.id)}
									role="tab"
									type="button"
								>
									<Icon name={VIEW_ICONS[v.kind] ?? "table"} />
									{v.name}
								</button>
							))}
						</div>
						{locked || !view ? null : (
							<>
								<button
									aria-haspopup="dialog"
									aria-label={`View options: ${view.name}`}
									className="db-viewbtn"
									onClick={(event) =>
										openPopup({
											kind: "view",
											anchor: event.currentTarget,
											view,
											mode: "menu",
										})
									}
									ref={viewButton}
									type="button"
								>
									<Icon name="more-horizontal" size="sm" />
								</button>
								<Menu
									items={[
										{ heading: "New view (20 at most)" },
										{
											label: "Table",
											icon: "table",
											onSelect: () => {
												afterAdd.current = addView;
											},
										},
										{
											label: "Board",
											icon: "kanban",
											onSelect: () => {
												afterAdd.current = () => askGroup(null);
											},
										},
										{
											label: "Calendar",
											icon: "calendar",
											onSelect: () => {
												afterAdd.current = addCalendar;
											},
										},
										{
											label: "To-do list",
											icon: "list-todo",
											onSelect: () => {
												afterAdd.current = addTodo;
											},
										},
									]}
									onCloseAutoFocus={(event) => {
										const next = afterAdd.current;
										afterAdd.current = null;
										if (!next) return;
										// What opens now keeps the keyboard.
										event.preventDefault();
										setTimeout(next, 0);
									}}
									label="Add a view"
									trigger={
										<button
											aria-label="Add a view"
											className="db-viewbtn"
											disabled={views.length >= 20}
											type="button"
										>
											<Icon name="plus" size="sm" />
										</button>
									}
								/>
							</>
						)}
					</div>
					<div className="db-tools">
						<Button
							aria-label="Search in this database"
							aria-pressed={searchOpen}
							disabled={!db.online}
							icon="search"
							iconOnly
							onClick={() => (searchOpen ? closeSearch() : setSearching(true))}
							size="sm"
						/>
						<Button
							aria-haspopup="dialog"
							className={filtered ? "db-on" : undefined}
							disabled={!view}
							icon="filter"
							onClick={() => openFilter()}
							ref={filterButton}
							size="sm"
						>
							Filter
						</Button>
						{/* A to-do list is ordered by its dates. */}
						{todo ? null : (
							<Button
								aria-haspopup="dialog"
								className={sorts?.length ? "db-on" : undefined}
								disabled={!view}
								icon="arrows-up-down"
								onClick={(event) =>
									view &&
									openPopup({
										kind: "sort",
										anchor: event.currentTarget,
										view: view.id,
									})
								}
								size="sm"
							>
								Sort
							</Button>
						)}
						{locked || !view ? null : (
							<Menu
								align="end"
								items={[
									{ heading: "Columns in this view" },
									...orderedColumns(schema, view).map((c) => ({
										label: c.name,
										icon:
											c.id === TITLE_COLUMN
												? ("type" as const)
												: typeInfo(c.type).icon,
										toggle: true,
										checked: c.id === TITLE_COLUMN || shownIds.includes(c.id),
										disabled: c.id === TITLE_COLUMN,
										onSelect: () => {
											const hide = shownIds.includes(c.id);
											changeView(
												hiddenPatch(view, c.id, hide),
												hide ? `“${c.name}” is hidden in this view` : undefined,
											);
										},
									})),
								]}
								label="Columns in this view"
								trigger={
									<Button
										aria-label="Columns in this view"
										icon="sliders"
										iconOnly
										size="sm"
									/>
								}
							/>
						)}
						<Button
							disabled={locked || full}
							icon="plus"
							onClick={addEntry}
							size="sm"
							variant="primary"
						>
							{desktop && !todo ? "New entry" : "New"}
						</Button>
					</div>
				</div>
			)}
			{searchOpen ? (
				<div className="db-search">
					<input
						aria-label="Search in this database"
						// biome-ignore lint/a11y/noAutofocus: asked for by the button that shows it
						autoFocus
						className="control"
						maxLength={200}
						onChange={(event) => store.setQuery({ search: event.target.value })}
						onKeyDown={(event) => {
							if (event.key !== "Escape") return;
							event.stopPropagation();
							closeSearch();
						}}
						placeholder="Search in this database"
						type="search"
						value={db.query.search}
					/>
					<Button
						aria-label="Close the search"
						icon="x"
						iconOnly
						onClick={closeSearch}
						size="sm"
						variant="ghost"
					/>
				</div>
			) : null}
			{place ? null : (
				<Chips
					filter={filter}
					note={
						db.query.filter || db.query.sorts
							? "Only for you, not saved"
							: "Saved with this view"
					}
					onFilter={db.online ? setFilter : undefined}
					onSorts={db.online ? setSorts : undefined}
					schema={schema}
					sorts={todo ? [] : (sorts ?? [])}
				/>
			)}
			{full && !locked ? (
				<div className="db-offline">
					<Banner
						kind="warn"
						title={`This database is full: ${NOTES_DB_LIMITS.entries.toLocaleString("en-GB")} entries`}
					>
						Reading and changing work. For new entries, delete old ones first.
					</Banner>
				</div>
			) : null}
			{view &&
			view.kind !== "table" &&
			view.kind !== "board" &&
			view.kind !== "calendar" &&
			!todo ? (
				<p className="db-kind">This view is shown here as a table.</p>
			) : null}
			{view?.kind === "calendar" ? (
				<CalendarView
					change={change}
					context={context}
					db={db}
					full={full}
					key={view.id}
					locked={locked}
					narrowed={filtered || db.query.search !== ""}
					onAdd={(day) => {
						const column = view.dateBy;
						const made =
							column &&
							newEntry(NEW_TITLE, { [column]: { time: false, start: day } });
						// Not `showEntry`: neod does not know the entry yet, and is not asked for it.
						if (!made || !settle()) return;
						store.pin(made);
						setPanel({
							entry: made,
							gone: false,
							opener: { entry: made, column: TITLE_COLUMN },
						});
					}}
					onLeave={place?.onLeave}
					onOpen={(entry) =>
						showEntry(entry, { opener: { entry, column: TITLE_COLUMN } })
					}
					readOnly={readOnly}
					sorts={sorts}
					store={store}
					view={view}
				/>
			) : view?.kind === "board" ? (
				<BoardView
					change={change}
					columns={columns}
					context={context}
					db={db}
					editing={editing?.entry}
					filters={[filter, place?.extra]}
					full={full}
					locked={locked}
					now={now}
					onChoices={(column, option, anchor) =>
						openPopup({ kind: "choices", anchor, column, option })
					}
					onColumn={(column) => groupBy(view.id, column)}
					onLeave={place?.onLeave}
					onOpen={(entry) =>
						showEntry(entry, { opener: { entry, column: TITLE_COLUMN } })
					}
					onStatus={() => groupByStatus(view.id)}
					onTitle={(entry) => open({ entry, column: TITLE_COLUMN })}
					sorts={sorts}
					store={store}
					view={view}
				>
					{states}
				</BoardView>
			) : todo && !db.unread ? (
				<div className="db-scroll scroll-thin">
					<TodoView
						block={place !== undefined}
						columns={columns}
						context={context}
						due={db.due}
						full={full}
						loadingGroups={db.loadingGroups}
						locked={locked}
						online={db.online}
						narrowed={filtered || db.query.search !== ""}
						onAdd={(title, date) => {
							const due = dbDueColumn(schema)?.id;
							return (
								newEntry(
									title,
									date && due ? { [due]: { time: false, start: date } } : {},
								) !== null
							);
						}}
						onClearFilter={
							filtered && db.online
								? () =>
										onlyHere && place
											? place.onExtra?.(undefined)
											: setFilter(undefined)
								: undefined
						}
						onClearSearch={db.query.search ? closeSearch : undefined}
						onClock={() => store.clockTick()}
						onDate={(entry, column) => open({ entry, column })}
						onDelete={(entry) =>
							change(
								[{ op: "entry.delete", entry: entry.id, at: now() }],
								"Entry deleted",
							)
						}
						onDoneOpen={(isOpen) => store.setDoneOpen(isOpen)}
						onGroup={(key) => void store.loadDueGroup(key)}
						onLeave={place?.onLeave}
						onMove={(entry, sort) =>
							change([{ op: "entry.move", entry, sort }])
						}
						onOpen={(entry) =>
							showEntry(entry, { opener: { entry, column: TITLE_COLUMN } })
						}
						onRoles={(commands) => change(commands, "To-do list set up")}
						onTick={tick}
						readOnly={readOnly}
						say={(message) => toast(message, { kind: "info" })}
						schema={schema}
					/>
					<p className="sr-only" role="status">
						{menu ? "" : said}
					</p>
				</div>
			) : (
				<div className="db-scroll scroll-thin">
					<DbTable
						addColumn={
							locked ? null : (
								<Menu
									items={[
										{ heading: "New column (50 at most)" },
										...OFFERED_TYPES.map((type) => ({
											label: typeInfo(type).label,
											icon: typeInfo(type).icon,
											// After the menu has closed, so that it does not take the focus from the name.
											onSelect: () => {
												adding.current = true;
												setTimeout(() => newColumn(type), 0);
											},
										})),
										{
											node: (
												<p className="dim t11 db-note db-things-note">
													A neod thing is a machine, stack, container, share,
													backup or saved server.
												</p>
											),
										},
									]}
									label="New column"
									onCloseAutoFocus={(event) => {
										if (adding.current) event.preventDefault();
										adding.current = false;
									}}
									trigger={
										<button
											aria-label="Add a column"
											className="db-addcol"
											disabled={schema.columns.length >= 50}
											type="button"
										>
											<Icon name="plus" size="sm" />
										</button>
									}
								/>
							)
						}
						onColumn={(id) => openColumn(id)}
						onLeave={place?.onLeave}
						onWidth={(id, width) => changeView(widthPatch(view, id, width))}
						openColumn={menu?.column}
						addRow={
							locked || full || empty ? null : (
								<button className="db-addbtn" onClick={addEntry} type="button">
									+ New entry
								</button>
							)
						}
						columns={columns}
						context={context}
						foot={foot}
						keep={[editing?.entry, panel?.entry].filter(
							(e): e is string => !!e,
						)}
						onFoot={
							locked
								? undefined
								: (column, anchor) =>
										openPopup({ kind: "sum", anchor, column, before: schema })
						}
						onMove={locked ? undefined : moveEntry}
						onRow={
							locked
								? undefined
								: (id, anchor) =>
										openPopup({
											kind: "row",
											anchor,
											entry: id,
											title: db.entry(id)?.title ?? "",
										})
						}
						name={name}
						onOpen={(ref) => showEntry(ref.entry, { opener: ref })}
						titleOpens={!desktop}
						onClear={(ref) => set(ref, undefined)}
						onEdit={open}
						onToggle={(ref) => {
							const at = db.entry(ref.entry)?.values[ref.column];
							set(ref, at === true ? undefined : true);
						}}
						readOnly={locked}
						rows={db.rows}
						total={db.total}
					/>
					{states}
					<p className="sr-only" role="status">
						{menu ? "" : said}
					</p>
					{db.hasMore ? (
						<div className="db-more">
							<span>
								Showing {db.rows.length.toLocaleString("en-GB")} of{" "}
								{db.total.toLocaleString("en-GB")}
							</span>
							<Button
								loading={db.loadingMore}
								onClick={() => void store.loadMore()}
								size="sm"
							>
								{`Load ${PART} more`}
							</Button>
							<span>Search looks through all of them.</span>
						</div>
					) : null}
				</div>
			)}
			{place ? null : (
				<OwnText
					createSocket={createSocket}
					hasText={db.hasText}
					id={id}
					notify={(message, kind) => toast(message, { kind })}
					readOnly={readOnly}
				/>
			)}
			{editing && anchor && entry && column ? (
				<CellPopup
					anchor={anchor.isConnected ? anchor : (root.current ?? anchor)}
					keepOnAnchor
					key={cellKey(editing)}
					label={`${column.name} of ${entry.title}`}
					onDismiss={(reason) => {
						// Typed text that cannot be saved is not thrown away by a click elsewhere.
						if (reason === "outside" && leave.current?.save() === false) return;
						if (reason === "escape") leave.current?.discard();
						close(reason === "escape");
					}}
				>
					{cellNotice ? (
						<div className="db-notice">
							<p className="err" role="alert">
								{cellNotice}
							</p>
							<Button icon="x" onClick={() => close(true)} size="sm">
								Close
							</Button>
						</div>
					) : null}
					<CellEditor
						away={leaveForElsewhere}
						blocked={cellNotice !== null || locked}
						now={now}
						take={takeForReminders}
						schema={schema}
						change={changeColumns}
						close={() => close(true)}
						column={column}
						current={() => {
							const at = store.getSnapshot().entry(editing.entry);
							return at && rawCell(at, column);
						}}
						entry={entry}
						leave={leave}
						keptKey={`${id}:${cellKey(editing)}`}
						keptOf={{
							databaseId: id,
							what: `${column.name} of ${entry.title}`,
							entry: editing.entry,
							column: editing.column,
							type: column.type,
						}}
						lost={!!(cellGone || entryGone)}
						notify={(message) => toast(message, { kind: "error" })}
						pages={pages}
						save={(value, refused) =>
							entryGone ? false : set(editing, value, refused)
						}
						today={today}
						timeZone={db.timeZone}
						serverName={db.serverName}
						upload={(file) => store.upload(file)}
					/>
				</CellPopup>
			) : null}
			{panel || pending.length ? (
				<EntryPanel
					columns={orderedColumns(schema, view).filter(
						(c) => c.id !== TITLE_COLUMN,
					)}
					context={context}
					editing={editing !== null || popup !== null}
					entry={panel?.entry ? db.entry(panel.entry) : undefined}
					full={wide}
					locked={locked}
					name={name}
					notice={db.online ? null : OFFLINE}
					onClose={() => closePanel()}
					onDelete={deleteEntry}
					onField={(column) => {
						if (panel?.entry) open({ entry: panel.entry, column, panel: true });
					}}
					onFull={setWide}
					onNext={
						steps &&
						steps.at >= 0 &&
						(steps.at < steps.list.length - 1 || steps.more)
							? () => void step(1)
							: undefined
					}
					onPrevious={steps && steps.at > 0 ? () => void step(-1) : undefined}
					inline={(column, of) => {
						if (column.type !== "reminder" || readOnly) return null;
						const due = dbDueColumn(schema);
						const done = dbDone(schema);
						const ref = { entry: of.id, column: column.id };
						return (
							<ReminderEditor
								away={leaveForElsewhere}
								blocked={!db.online}
								now={now}
								take={() => takeForReminders(column.id)}
								column={column}
								done={done.ok && isDone(done, of)}
								due={due ? asDate(of.values[due.id]) : null}
								entry={of}
								key={`${of.id}:${column.id}`}
								keptKey={`${id}:${cellKey(ref)}`}
								keptOf={{
									databaseId: id,
									what: `${column.name} of ${of.title}`,
									entry: of.id,
									column: column.id,
									type: column.type,
								}}
								lost={db.gone(of.id) || of.deletedAt !== null}
								ruling={dbReminderColumn(schema)?.id === column.id}
								save={(value, refused) => set(ref, value, refused)}
								timeZone={db.timeZone}
								today={today}
								value={of.values[column.id]}
							/>
						);
					}}
					changes={(of) => (
						<ChangesList
							context={context}
							databaseId={id}
							entry={of}
							locked={locked}
							now={now()}
							online={db.online}
							onPutBack={(column, value) =>
								set({ entry: of.id, column: column.id }, value)
							}
							rev={db.rev}
						/>
					)}
					onRestore={() => {
						if (panel?.entry)
							change(
								[{ op: "entry.restore", entry: panel.entry }],
								"Entry restored",
							);
					}}
					onToggle={(column) => {
						if (!panel?.entry) return;
						const at = db.entry(panel.entry)?.values[column];
						set({ entry: panel.entry, column }, at === true ? undefined : true);
					}}
					open={panel !== null}
					past={past}
					panelRef={panelRef}
					state={
						panel?.gone || (panel?.entry && db.gone(panel.entry))
							? "gone"
							: panel?.entry && db.entry(panel.entry)
								? "ready"
								: "loading"
					}
				>
					{[...new Set([...(panel?.entry ? [panel.entry] : []), ...pending])]
						.map((id) => db.entry(id))
						.map((of) =>
							of ? (
								<div hidden={of.id !== panel?.entry} key={of.id}>
									<EntryPage
										createSocket={createSocket}
										history={past && of.id === panel?.entry}
										now={now}
										onHistory={(open) => setPastOf(open ? of.id : null)}
										tags={pageTags}
										databaseId={id}
										online={db.online}
										deleted={of.deletedAt !== null}
										entryId={of.id}
										notify={(message, kind, action) =>
											toast(message, {
												kind,
												...(action ? { action, duration: 10_000 } : {}),
											})
										}
										title={of.title}
										onPagesChanged={() => treeChanged.current?.()}
										onPending={(waiting) => setWaiting(of.id, waiting)}
										openPage={() => store.openPage(of.id)}
										pageId={of.pageId}
										pageTrashed={(page) => trashedPages.has(page)}
										readOnly={readOnly}
										visible={of.id === panel?.entry}
									/>
								</div>
							) : null,
						)}
				</EntryPanel>
			) : null}
			{menu && menuColumn && menuAnchor ? (
				<CellPopup
					anchor={menuAnchor}
					key={`${menu.column}:${menu.mode}`}
					label={`Column ${menuColumn.name}`}
					onDismiss={(reason) => {
						if (reason === "outside" && menuLeave.current?.() === false) return;
						if (reason === "escape") menuLeave.current?.discard?.();
						closeColumn(reason === "escape");
					}}
				>
					<ColumnPanel
						actions={{
							change: changeColumns,
							move: (step) => {
								const patch = movePatch(schema, view, menu.column, step);
								if (!patch || !view || !changeView(patch)) return;
								const at = columnPlace(
									schema,
									{ ...view, ...patch },
									menu.column,
								);
								setSaid(
									`${menuColumn.name} is now column ${at.at} of ${at.of}.`,
								);
							},
							resize: (step) => {
								const now = columns.find((c) => c.id === menu.column);
								if (!now) return;
								const patch = widthPatch(
									view,
									menu.column,
									(view?.widths?.[menu.column] ?? now.width) +
										step * WIDTH_STEP,
								);
								if (changeView(patch))
									setSaid(
										`${menuColumn.name} is ${patch.widths[menu.column]} pixels wide.`,
									);
							},
							hide: () => {
								closeColumn(false);
								changeView(
									hiddenPatch(view, menu.column, true),
									`“${menuColumn.name}” is hidden in this view`,
								);
							},
							remove: () => {
								closeColumn(false);
								setRemoving(menu);
							},
							changeType: (to) => {
								closeColumn(to === menuColumn.type);
								if (to !== menuColumn.type) setRetype({ ...menu, to });
							},
							close: () => closeColumn(true),
							sort: () => {
								closeColumn(true);
								setSorts([{ column: menu.column, dir: "asc" }]);
							},
							filter: () => {
								closeColumn(false);
								openFilter(menu.column);
							},
							sum: (fn) => {
								closeColumn(true);
								setSum(menu.column, fn);
							},
						}}
						follows={
							menuColumn.type === "status"
								? statusChoices(schema).map((choice) => ({
										...choice,
										current:
											choice.from.join() ===
											chosenFrom(schema, menuColumn).join(),
									}))
								: undefined
						}
						sum={sumOf(menu.column)}
						canLeft={movePatch(schema, view, menu.column, -1) !== null}
						canRight={movePatch(schema, view, menu.column, 1) !== null}
						column={menuColumn}
						gone={goneMessage(menu.before, schema, menu.column)}
						initial={menu.mode}
						isTitle={menu.column === TITLE_COLUMN}
						leave={menuLeave}
						databaseId={id}
						offline={!db.online}
						place={columnPlace(schema, view, menu.column)}
						said={said}
					/>
				</CellPopup>
			) : null}
			{history ? (
				<HistoryDialog
					name={name}
					now={now()}
					timeZone={db.timeZone}
					onBringBack={async (entryId) => {
						// The change is made to an entry that is at hand.
						if (await store.show(entryId))
							change(
								[{ op: "entry.restore", entry: entryId }],
								"Entry restored",
							);
					}}
					onClose={() => onHistory?.(null)}
					onPurge={async (entryId) => {
						if (await store.show(entryId))
							change(
								[{ op: "entry.purge", entry: entryId }],
								"Entry deleted for good",
							);
					}}
					online={db.online}
					onView={(view) => onHistory?.(view)}
					readOnly={readOnly}
					restored={() => saved.current?.dismiss()}
					rev={db.rev}
					saving={db.saving}
					schema={schema}
					stillDeleted={(entryId) =>
						!db.gone(entryId) && db.entry(entryId)?.deletedAt !== null
					}
					store={store}
					view={history}
				/>
			) : null}
			{popup ? (
				<CellPopup
					anchor={
						popup.anchor.isConnected
							? popup.anchor
							: (root.current as HTMLElement)
					}
					key={`${popup.kind}:${"view" in popup ? (typeof popup.view === "string" ? popup.view : (popup.view?.id ?? "new")) : ""}`}
					label={
						popup.kind === "filter"
							? "Filter"
							: popup.kind === "sort"
								? "Sort"
								: popup.kind === "group"
									? "Group by"
									: popup.kind === "choices"
										? `Choices of ${schema.columns.find((c) => c.id === popup.column)?.name ?? "a column"}`
										: popup.kind === "view"
											? `View ${popup.view.name}`
											: popup.kind === "row"
												? `Move ${popup.title}`
												: "Below the column"
					}
					onDismiss={(reason) => {
						// A filter has nothing to give up: Escape keeps what was typed, as a click does.
						const keeps = reason === "outside" || popup.kind === "filter";
						if (keeps && popupLeave.current?.() === false) return;
						if (!keeps) popupLeave.current?.discard?.();
						if (reason === "escape") closePopup();
						else setPopup(null);
					}}
				>
					{popupContent()}
				</CellPopup>
			) : null}
			{deletingView ? (
				<ConfirmDialog
					confirmDisabled={
						locked || !views.some((v) => v.id === deletingView.id)
					}
					confirmLabel="Delete view"
					danger
					message={
						views.some((v) => v.id === deletingView.id)
							? "Its filter, order and columns as set here go with it. The entries stay. Undo brings the view back."
							: "This view was deleted meanwhile."
					}
					onConfirm={() => {
						const other = views.find((v) => v.id !== deletingView.id);
						if (
							change(
								[{ op: "view.delete", view: deletingView.id }],
								`Deleted the view “${deletingView.name}”`,
							) &&
							other
						)
							showView(other.id);
					}}
					onOpenChange={(open) => {
						if (!open) {
							setDeletingView(null);
							setTimeout(() => root.current?.focus(), 0);
						}
					}}
					open
					title={`Delete the view “${deletingView.name}”?`}
				/>
			) : null}
			{removing && removed ? (
				<ConfirmDialog
					confirmDisabled={
						locked || !schema.columns.some((c) => c.id === removing.column)
					}
					confirmLabel="Delete column"
					danger
					message={
						goneMessage(removing.before, schema, removing.column) ??
						(db.online
							? "The column and what is in it are not shown any more, in no view. The entries stay. Undo brings the column back with its values, and the columns as they were stay in the database’s history."
							: OFFLINE)
					}
					onConfirm={() => {
						change(
							[{ op: "column.delete", column: removing.column }],
							`Deleted the column “${removed.name}”`,
						);
					}}
					onOpenChange={(open) => {
						if (!open) {
							setRemoving(null);
							// A column that is gone leaves the keyboard to the one before it.
							const at = shownIds.indexOf(removing.column);
							const next = shownIds[at - 1] ?? shownIds[at + 1];
							focusSoon(
								() =>
									headElement(removing.column) ??
									(next ? headElement(next) : null) ??
									root.current,
							);
						}
					}}
					open
					title={`Delete the column “${removed.name}”?`}
				/>
			) : null}
			{retype && retyped ? (
				<TypeChangeDialog
					column={retyped}
					gone={goneMessage(retype.before, schema, retype.column)}
					offline={!db.online}
					onApply={(command, ifRev) => {
						const commands = [command];
						words.current.set(
							commands,
							`“${retyped.name}” is now of the type ${typeInfo(retype.to).label}`,
						);
						saved.current?.dismiss();
						return store.sendFor(commands, ifRev);
					}}
					onClose={() => {
						setRetype(null);
						toHead(retype.column);
					}}
					reload={store.reload}
					plan={() => store.planType(retype.column, retype.to as never)}
					rev={db.rev}
					saving={db.saving}
					to={retype.to}
				/>
			) : null}
		</div>
	);
	// One feed of neod's things for the cells, the panel and the popups.
	return <ThingsProvider online={db.online}>{page}</ThingsProvider>;
}

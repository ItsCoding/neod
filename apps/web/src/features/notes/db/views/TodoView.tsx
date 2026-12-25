// A database view as a to-do list: the line to add one, the groups by due date and a line per entry to tick off.
import {
	asDate,
	asReminder,
	type DbColumn,
	type DbCommand,
	type DbDueGroup,
	type DbEntry,
	type DbSchema,
	dbDone,
	dbDueColumn,
	dbReminderColumn,
	isDone,
	TITLE_COLUMN,
} from "@neo/shared";
import clsx from "clsx";
import {
	type FormEvent,
	type KeyboardEvent,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { Menu } from "@/components/ui/menu";
import { CellPopup } from "../CellPopup";
import { type CellContext, CellValue } from "../CellValue";
import { cellKey } from "../DbTable";
import { newDbId } from "../ids";
import { useUnsaved } from "../kept";
import { MiniMonth } from "../MiniMonth";
import type { ShownColumn } from "../model";
import { moveSort } from "../query";
import { ReminderSigns } from "../ReminderSigns";
import { PART } from "../store";
import { filled } from "./filled";
import {
	type DueGroupView,
	type DueView,
	doneChoices,
	dueChoices,
	dueWords,
	guessRoles,
	missingWords,
	NEW,
	reminderChoices,
	roleCommands,
	sameDue,
	type TodoRoles,
} from "./todo-model";
import "./todo.css";

/** How often the list looks at the clock. */
const CLOCK_MS = 15_000;

export function TodoView({
	schema,
	due,
	columns,
	context,
	locked,
	readOnly,
	full,
	online,
	block,
	narrowed,
	onClearFilter,
	onClearSearch,
	onAdd,
	onTick,
	onOpen,
	onDate,
	onDelete,
	onMove,
	onRoles,
	onGroup,
	onDoneOpen,
	onClock,
	loadingGroups,
	onLeave,
	say,
}: {
	schema: DbSchema;
	/** Null while "done" or "due" is still to be chosen. */
	due: DueView | null;
	columns: readonly ShownColumn[];
	context: CellContext;
	/** View only or offline: nothing is changed. */
	locked: boolean;
	readOnly: boolean;
	/** The database takes no new entry. */
	full: boolean;
	/** False: what was not read cannot be read now. */
	online: boolean;
	/** Shown inside a note: the line comes on request. */
	block: boolean;
	/** A filter or a search leaves entries out. */
	narrowed: boolean;
	onClearFilter?: () => void;
	onClearSearch?: () => void;
	onAdd(title: string, due: string | undefined): boolean;
	onTick(entry: DbEntry, done: boolean): void;
	onOpen(entry: string): void;
	/** The editor of the date, at the date of the line. */
	onDate(entry: string, column: string): void;
	onDelete(entry: DbEntry): void;
	onMove(entry: string, sort: string): boolean;
	onRoles(commands: DbCommand[]): boolean;
	onGroup(key: DbDueGroup): void;
	onDoneOpen(open: boolean): void;
	onClock(): void;
	/** The groups whose next entries are on their way. */
	loadingGroups: ReadonlySet<string | null>;
	onLeave?: (to: "up" | "down") => void;
	say(message: string): void;
}) {
	const root = useRef<HTMLDivElement>(null);
	const [current, setCurrent] = useState<string | null>(null);
	const [adding, setAdding] = useState(false);
	const [dragged, setDragged] = useState<{ id: string; over: string } | null>(
		null,
	);
	/** A pointer on a title: whether it became a drag, and whether that was given up. */
	const press = useRef<{
		x: number;
		y: number;
		moved: boolean;
		off?: boolean;
	} | null>(null);
	const focused = useRef<{ element: Element; at: number } | null>(null);
	const headings = useId();

	const clock = useRef(onClock);
	clock.current = onClock;
	useEffect(() => {
		const tick = () => clock.current();
		const timer = setInterval(tick, CLOCK_MS);
		// A device that slept has a timer that is late.
		document.addEventListener("visibilitychange", tick);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
		};
	}, []);

	const dragging = dragged !== null;
	useEffect(() => {
		if (!dragging) return;
		const onEscape = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			if (press.current) press.current.off = true;
			setDragged(null);
		};
		window.addEventListener("keydown", onEscape, true);
		return () => window.removeEventListener("keydown", onEscape, true);
	}, [dragging]);
	/** The line of this list that is at a point of the screen. */
	const rowAt = (x: number, y: number): string | undefined => {
		const row = document
			.elementFromPoint?.(x, y)
			?.closest<HTMLElement>("[data-todo-row]");
		return row && root.current?.contains(row) ? row.dataset.todoRow : undefined;
	};

	const shown = due?.groups.flatMap((g) => g.entries) ?? [];
	const tab = shown.some((e) => e.id === current) ? current : shown[0]?.id;

	const mains = () => [
		...(root.current?.querySelectorAll<HTMLElement>("[data-row-main]") ?? []),
	];
	// A line that changes its group is drawn anew: the keyboard goes to what is now in its place.
	useLayoutEffect(() => {
		const was = focused.current;
		if (!was || was.element.isConnected) return;
		if (document.activeElement !== document.body) return;
		const all = mains();
		(all[Math.min(was.at, all.length - 1)] ?? root.current)?.focus();
	});

	if (!due)
		return <TodoSetup locked={locked} onRoles={onRoles} schema={schema} />;

	const done = dbDone(schema);
	const column = dbDueColumn(schema) as DbColumn;
	const doneColumn = done.ok ? done.column : null;
	const reminderColumn = dbReminderColumn(schema);
	const quiet = columns.filter(
		(c) =>
			!c.isTitle &&
			c.id !== column.id &&
			// Its bell and repeat signs say it.
			c.id !== reminderColumn?.id &&
			!(c.id === doneColumn?.id && c.type === "checkbox"),
	);

	const groupOf = (id: string) =>
		due.groups.find((g) => g.entries.some((e) => e.id === id));

	const move = (id: string, to: number) => {
		const group = groupOf(id);
		if (!group) return;
		const run = sameDue(group.entries, column.id, id, due.timeZone);
		const from = group.entries.findIndex((e) => e.id === id);
		if (to === from) return;
		if (to < run.from || to > run.to) {
			say(
				"The date decides the order here. Only entries due at the same time can be moved.",
			);
			return;
		}
		const same = group.entries.slice(run.from, run.to + 1);
		const sort = moveSort(
			same,
			id,
			to - run.from,
			group.more && run.to === group.entries.length - 1,
		);
		if (sort !== null) onMove(id, sort);
	};

	const focusRow = (id: string | undefined, part = "[data-row-main]") => {
		if (!id) return;
		setCurrent(id);
		root.current
			?.querySelector<HTMLElement>(`[data-todo-row="${id}"] ${part}`)
			?.focus();
	};

	const onKeyDown = (
		event: KeyboardEvent<HTMLElement>,
		entry: DbEntry,
		main: boolean,
	) => {
		if (event.ctrlKey || event.metaKey) return;
		const at = shown.findIndex((e) => e.id === entry.id);
		const up = event.key === "ArrowUp";
		if (up || event.key === "ArrowDown") {
			event.preventDefault();
			if (event.altKey) {
				if (locked) return;
				const group = groupOf(entry.id);
				const index = group?.entries.findIndex((e) => e.id === entry.id) ?? 0;
				const to = index + (up ? -1 : 1);
				if (group && to >= 0 && to < group.entries.length) move(entry.id, to);
				return;
			}
			const next = shown[at + (up ? -1 : 1)];
			if (next)
				focusRow(next.id, main ? "[data-row-main]" : "input[type=checkbox]");
			else onLeave?.(up ? "up" : "down");
			return;
		}
		if (event.altKey) return;
		if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			focusRow(shown.at(event.key === "Home" ? 0 : -1)?.id);
		} else if (event.key === " " && main) {
			event.preventDefault();
			if (!locked && done.ok) onTick(entry, !isDone(done, entry));
		} else if (event.key === "Delete" && !locked) {
			event.preventDefault();
			onDelete(entry);
		}
	};

	const count = (key: DbDueGroup) =>
		due.groups.find((g) => g.key === key)?.count ?? 0;
	const open = due.groups.reduce(
		(sum, g) => (g.key === "done" ? sum : sum + g.count),
		0,
	);
	const nothingFound = narrowed && open === 0 && count("done") === 0;

	const line = (group: DueGroupView, entry: DbEntry) => {
		const ticked = done.ok && isDone(done, entry);
		const value = asDate(entry.values[column.id]);
		const words = value
			? dueWords(value, due.day, due.timeZone, due.now, ticked)
			: null;
		const at = group.entries.findIndex((e) => e.id === entry.id);
		const stop = entry.id === tab ? 0 : -1;
		const values = quiet.filter((c) => filled(entry, c, context));
		const reminder = dbReminderColumn(context.schema);
		const rule = reminder ? asReminder(entry.values[reminder.id]) : null;
		const signed = !!(rule?.remind || rule?.repeat);
		return (
			<li
				className={clsx(
					"db-titem",
					ticked && "is-done",
					dragged?.id === entry.id && "is-dragged",
					dragged?.over === entry.id && "is-drop",
				)}
				data-todo-row={entry.id}
				key={entry.id}
				onFocus={(event) => {
					setCurrent(entry.id);
					focused.current = {
						element: event.target,
						at: shown.findIndex((e) => e.id === entry.id),
					};
				}}
			>
				<label className="db-tick">
					<input
						aria-label={`Done: ${entry.title}`}
						checked={ticked}
						className="db-check"
						disabled={locked}
						onChange={() => onTick(entry, !ticked)}
						onKeyDown={(event) => onKeyDown(event, entry, false)}
						tabIndex={stop}
						type="checkbox"
					/>
				</label>
				<div className="db-tbody">
					<button
						className="db-ttitle"
						data-cell={cellKey({ entry: entry.id, column: TITLE_COLUMN })}
						data-row-main
						onClick={() => {
							// The end of a drag is no click.
							const moved = press.current?.moved;
							press.current = null;
							if (!moved) onOpen(entry.id);
						}}
						onKeyDown={(event) => {
							// A key is no part of an earlier drag.
							if (event.key === "Enter") press.current = null;
							onKeyDown(event, entry, true);
						}}
						onPointerCancel={() => setDragged(null)}
						onPointerDown={(event) => {
							press.current = null;
							// A finger on a line scrolls the list: there, the menu moves it.
							if (event.button !== 0 || event.pointerType === "touch") return;
							press.current = {
								x: event.clientX,
								y: event.clientY,
								moved: false,
							};
							event.currentTarget.setPointerCapture?.(event.pointerId);
						}}
						onPointerMove={(event) => {
							const from = press.current;
							if (!from || from.off || event.buttons === 0 || locked) return;
							const started =
								!from.moved && Math.abs(event.clientY - from.y) > 4;
							from.moved ||= started;
							if (!from.moved) return;
							// What was marked elsewhere would be pulled along.
							if (started) window.getSelection()?.removeAllRanges();
							setDragged({
								id: entry.id,
								over: rowAt(event.clientX, event.clientY) ?? "",
							});
						}}
						onPointerUp={(event) => {
							// Let go outside the list, nothing moves.
							const over = rowAt(event.clientX, event.clientY);
							if (dragged && over && !press.current?.off) {
								const to = group.entries.findIndex((e) => e.id === over);
								if (to >= 0) move(dragged.id, to);
								else
									say("The date decides the group. Change the date instead.");
							}
							setDragged(null);
						}}
						tabIndex={stop}
						type="button"
					>
						{entry.title}
					</button>
					{values.length || signed ? (
						// biome-ignore lint/a11y/useKeyWithClickEvents: the title beside it opens by keyboard
						// biome-ignore lint/a11y/noStaticElementInteractions: a wider place to click
						<div
							className="db-tmeta"
							onClick={(event) => {
								if (!(event.target as Element).closest("a")) onOpen(entry.id);
							}}
						>
							<ReminderSigns value={rule} />
							{values.map((c) => (
								<span key={c.id}>
									{c.type === "checkbox" ? (
										c.name
									) : (
										<>
											{c.type === "number" || c.type === "date" ? (
												<span>{c.name}</span>
											) : null}
											<CellValue column={c} context={context} entry={entry} />
										</>
									)}
								</span>
							))}
						</div>
					) : null}
				</div>
				{locked ? (
					<span className={clsx("db-due", words?.tone && `db-${words.tone}`)}>
						{words?.text}
						{words?.late ? <small>{words.late}</small> : null}
					</span>
				) : (
					<button
						aria-label={
							words
								? `Due ${words.text}${words.late ? `, ${words.late}` : ""}. Change the date of ${entry.title}`
								: `Add a due date to ${entry.title}`
						}
						className={clsx(
							"db-due",
							words ? words.tone && `db-${words.tone}` : "is-empty",
						)}
						data-cell={cellKey({ entry: entry.id, column: column.id })}
						onClick={() => onDate(entry.id, column.id)}
						tabIndex={stop}
						type="button"
					>
						{words ? (
							<>
								{words.text}
								{words.late ? <small>{words.late}</small> : null}
							</>
						) : (
							<Icon name="calendar" size="sm" />
						)}
					</button>
				)}
				{locked ? null : (
					<Menu
						align="end"
						items={[
							{
								label: "Change the date",
								icon: "calendar",
								// After the menu has closed and given up the focus.
								onSelect: () => {
									setTimeout(() => onDate(entry.id, column.id), 0);
								},
							},
							{
								label: "Move up",
								icon: "arrow-up",
								disabled: at <= 0,
								onSelect: () => move(entry.id, at - 1),
							},
							{
								label: "Move down",
								icon: "arrow-down",
								disabled: at >= group.entries.length - 1,
								onSelect: () => move(entry.id, at + 1),
							},
							{
								label: "Delete",
								icon: "trash",
								danger: true,
								onSelect: () => onDelete(entry),
							},
						]}
						label={entry.title}
						trigger={
							<button
								aria-label={`More for ${entry.title}`}
								className="db-tmore"
								tabIndex={stop}
								type="button"
							>
								<Icon name="more-horizontal" size="sm" />
							</button>
						}
					/>
				)}
			</li>
		);
	};

	const addLine =
		locked || full ? null : block && !adding ? (
			<button
				className="db-addbtn db-tadd"
				data-todo-open
				onClick={() => setAdding(true)}
				type="button"
			>
				+ Add a to-do
			</button>
		) : (
			<AddLine focus={block} onAdd={onAdd} today={due.day} />
		);

	return (
		<div className="db-todo" ref={root} tabIndex={-1}>
			{block ? null : addLine}
			{readOnly ? (
				<p className="db-tnote">You can read this list, not change it.</p>
			) : null}
			{nothingFound ? (
				<Empty
					actions={
						<>
							{onClearFilter ? (
								<Button onClick={onClearFilter}>Clear the filter</Button>
							) : null}
							{onClearSearch ? (
								<Button onClick={onClearSearch}>Clear the search</Button>
							) : null}
						</>
					}
					icon="search"
					title="Nothing matches"
				/>
			) : open === 0 ? (
				<Empty
					icon="list-todo"
					text={
						locked
							? undefined
							: "Type a title in the line and press Enter to add one."
					}
					title="Nothing to do"
				/>
			) : null}
			{due.groups.map((group) => {
				if (group.count === 0) return null;
				const heading = `${headings}-${group.key}`;
				const closed = group.key === "done" && !due.doneOpen;
				const label = (
					<>
						{group.label}{" "}
						<span className="db-tcount">
							{group.count.toLocaleString("en-GB")}
						</span>
					</>
				);
				return (
					<section aria-labelledby={heading} key={group.key}>
						<h3
							className={clsx(group.key === "overdue" && "is-late")}
							id={heading}
						>
							{group.key === "done" ? (
								<button
									aria-expanded={due.doneOpen}
									onClick={() => onDoneOpen(!due.doneOpen)}
									type="button"
								>
									{label}
									<Icon
										name={due.doneOpen ? "chevron-down" : "chevron-right"}
										size="xs"
									/>
								</button>
							) : (
								label
							)}
						</h3>
						{closed ? null : (
							<ul>{group.entries.map((e) => line(group, e))}</ul>
						)}
						{!closed && !online && group.entries.length === 0 ? (
							<p className="db-tnote">
								They are shown when the connection is back.
							</p>
						) : null}
						{!closed && group.more ? (
							<div className="db-more">
								<span>
									Showing {group.entries.length.toLocaleString("en-GB")} of{" "}
									{group.count.toLocaleString("en-GB")}
								</span>
								<Button
									aria-label={`Load ${PART} more of ${group.label}`}
									disabled={!online}
									loading={loadingGroups.has(group.key)}
									onClick={() => onGroup(group.key)}
									size="sm"
								>
									{`Load ${PART} more`}
								</Button>
							</div>
						) : null}
					</section>
				);
			})}
			{block ? addLine : null}
		</div>
	);
}

/** Title and date of a new one. Enter adds it and stays in the line. */
function AddLine({
	today,
	focus,
	onAdd,
}: {
	today: string;
	focus: boolean;
	onAdd(title: string, due: string | undefined): boolean;
}) {
	const [title, setTitle] = useState("");
	const [date, setDate] = useState<string>();
	const [picking, setPicking] = useState<HTMLElement | null>(null);
	const input = useRef<HTMLInputElement>(null);
	useUnsaved(() => title.trim() !== "");
	useEffect(() => {
		if (focus) input.current?.focus();
	}, [focus]);
	const back = () => {
		setPicking(null);
		setTimeout(() => input.current?.focus(), 0);
	};
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (title.trim() && onAdd(title.trim(), date)) {
			setTitle("");
			setDate(undefined);
		}
		input.current?.focus();
	};
	const words = date
		? dueWords({ time: false, start: date }, today, "UTC", 0, true).text
		: null;
	return (
		<form className="db-quick" onSubmit={submit}>
			<input
				aria-label="Add a to-do"
				className="control"
				data-todo-new
				maxLength={200}
				onChange={(event) => setTitle(event.target.value)}
				placeholder="Add a to-do, then Enter"
				ref={input}
				value={title}
			/>
			<Button
				aria-haspopup="dialog"
				aria-label={words ? `Due date: ${words}` : "Due date of the new one"}
				icon="calendar"
				iconOnly={!words}
				onClick={(event) => setPicking(event.currentTarget)}
			>
				{words}
			</Button>
			<Button type="submit" variant="primary">
				Add
			</Button>
			{picking ? (
				<CellPopup anchor={picking} label="Due date" onDismiss={back}>
					<MiniMonth
						onPick={(day) => {
							setDate(day);
							back();
						}}
						today={today}
						value={date}
					/>
					{date ? (
						<button
							className="menu-item"
							onClick={() => {
								setDate(undefined);
								back();
							}}
							type="button"
						>
							<span>No date</span>
						</button>
					) : null}
				</CellPopup>
			) : null}
		</form>
	);
}

/** Which column says when something is due, and what means done. */
function TodoSetup({
	schema,
	locked,
	onRoles,
}: {
	schema: DbSchema;
	locked: boolean;
	onRoles(commands: DbCommand[]): boolean;
}) {
	const dates = dueChoices(schema);
	const dones = doneChoices(schema);
	const guess = guessRoles(schema);
	const reminders = reminderChoices(schema);
	const [picked, setPicked] = useState<Partial<TodoRoles>>({});
	const ids = useId();
	// A column that went meanwhile is not chosen any more.
	const due =
		picked.due === NEW || dates.some((c) => c.id === picked.due)
			? (picked.due as string)
			: guess.due;
	const done =
		picked.done === NEW || dones.some((c) => c.value === picked.done)
			? (picked.done as string)
			: guess.done;
	const reminder =
		picked.reminder === NEW || reminders.some((c) => c.id === picked.reminder)
			? (picked.reminder as string)
			: guess.reminder;
	return (
		<div className="db-tsetup">
			<h3>Show as a to-do list</h3>
			{missingWords(schema).map((words) => (
				<p key={words} role="status">
					{words}
				</p>
			))}
			{locked ? (
				<p className="dim">
					Somebody who may change this database can choose it, when neod is
					reachable.
				</p>
			) : (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						onRoles(roleCommands(schema, { due, done, reminder }, newDbId));
					}}
				>
					<label className="label" htmlFor={`${ids}-due`}>
						Which column says when it is due?
					</label>
					<select
						className="control"
						id={`${ids}-due`}
						onChange={(event) =>
							setPicked((now) => ({ ...now, due: event.target.value }))
						}
						value={due}
					>
						{dates.map((c) => (
							<option key={c.id} value={c.id}>
								{c.name}
							</option>
						))}
						<option value={NEW}>Add a date column “Due”</option>
					</select>
					<label className="label" htmlFor={`${ids}-done`}>
						What means done?
					</label>
					<select
						className="control"
						id={`${ids}-done`}
						onChange={(event) =>
							setPicked((now) => ({ ...now, done: event.target.value }))
						}
						value={done}
					>
						{dones.map((c) => (
							<option key={c.value} value={c.value}>
								{c.label}
							</option>
						))}
						<option value={NEW}>Add a tick column “Done”</option>
					</select>
					<label className="label" htmlFor={`${ids}-reminder`}>
						Which column holds the reminder and the repeat?
					</label>
					<select
						className="control"
						id={`${ids}-reminder`}
						onChange={(event) =>
							setPicked((now) => ({ ...now, reminder: event.target.value }))
						}
						value={reminder}
					>
						{reminders.map((c) => (
							<option key={c.id} value={c.id}>
								{c.name}
							</option>
						))}
						<option value={NEW}>Add a column “Reminder”</option>
					</select>
					<p className="dim t11">No entry is changed by this.</p>
					<Button type="submit" variant="primary">
						Show the list
					</Button>
				</form>
			)}
		</div>
	);
}

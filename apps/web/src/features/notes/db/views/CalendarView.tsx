// A database as a calendar: the month or week of a date column. An entry is dragged to another day, or moved by
// "Move to…" (the way of the keyboard and the phone); its start and end move by whole days.
import {
	addDays,
	type DbColumn,
	type DbCommand,
	type DbEntry,
	type DbSort,
	type DbView,
	dayOfInstant,
	dbReminderColumn,
	timeOfInstant,
} from "@neo/shared";
import clsx from "clsx";
import {
	type CSSProperties,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { formatClock } from "@/lib/format";
import { useIsDesktop } from "@/lib/hooks";
import { CellPopup } from "../CellPopup";
import type { CellContext } from "../CellValue";
import { focusSoon } from "../focus-soon";
import { newDbId } from "../ids";
import { MiniMonth } from "../MiniMonth";
import { ReminderSigns, reminderSignWords } from "../ReminderSigns";
import type { DbSnapshot, DbStore } from "../store";
import { calendarPlace } from "./calendar-focus";
import {
	calendarColumn,
	calendarOrder,
	cutLanes,
	type Dated,
	dateOf,
	daysBetween,
	firstDayOf,
	firstDayOfWeek,
	layoutWeek,
	longDay,
	movedBy,
	type Period,
	periodTitle,
	rangeOf,
	shortDay,
	stepAnchor,
	weekdayName,
} from "./calendar-model";
import { useCardDrag } from "./use-card-drag";
import "./calendar.css";

export type CalendarViewProps = {
	store: DbStore;
	db: DbSnapshot;
	view: DbView;
	context: CellContext;
	sorts: readonly DbSort[] | undefined;
	/** Nothing may be changed: view only, or offline. */
	locked: boolean;
	readOnly: boolean;
	full: boolean;
	/** A filter or search hides entries. */
	narrowed: boolean;
	onOpen(entry: string): void;
	/** A new entry on a day. */
	onAdd(day: string): void;
	change(commands: DbCommand[], message?: string): boolean;
	/** A calendar in a note: the arrows leave it at its first and last week. */
	onLeave?(to: "up" | "down"): void;
};

type Popup = { anchor: HTMLElement } & (
	| { kind: "entry" | "move"; entry: string; day?: string }
	| { kind: "day"; day: string }
	| { kind: "undated" }
	| { kind: "column" }
);

/** The height of the day's number and of one entry, as in calendar.css. */
const HEAD = 26;
const LANE = 21;

const nameOf = (entry: DbEntry) => entry.title || "Untitled";
export function CalendarView(props: CalendarViewProps) {
	const { store, db, view, context, sorts, locked, readOnly } = props;
	const { schema } = context;
	const desktop = useIsDesktop();
	const toast = useToast();
	const root = useRef<HTMLDivElement>(null);
	const ghost = useRef<HTMLDivElement>(null);
	const [popup, setPopup] = useState<Popup | null>(null);
	const [picked, setPicked] = useState<string | null>(null);
	const [focused, setFocused] = useState<string | null>(null);
	const [said, setSaid] = useState("");
	const [, setTick] = useState(0);
	/** How many entries a day of a month has room for, by the height of a week. */
	const [room, setRoom] = useState(3);
	const refocus = useRef<string | null>(null);

	const firstDay = firstDayOfWeek(navigator.language);
	const today = dayOfInstant(Date.now() + db.skew, db.timeZone);
	const period = db.period;
	const anchor = db.anchor;
	const range = useMemo(
		() => rangeOf(anchor, period, firstDay),
		[anchor, period, firstDay],
	);
	const found = calendarColumn(schema, view);
	const column = found.column;
	const read =
		db.calendar?.from === range.from && db.calendar.to === range.to
			? db.calendar
			: undefined;
	const items = useMemo(
		() =>
			column
				? calendarOrder(
						db.rows,
						column.id,
						db.timeZone,
						sorts?.length ? { schema, sorts } : undefined,
					)
				: [],
		[column, db.rows, db.timeZone, sorts, schema],
	);
	const byDay = useMemo(() => {
		const days = new Map<string, Dated[]>();
		for (const item of items)
			for (
				let day = item.first < range.from ? range.from : item.first;
				day <= item.last && day <= range.to;
				day = addDays(day, 1)
			) {
				const list = days.get(day);
				if (list) list.push(item);
				else days.set(day, [item]);
			}
		return days;
	}, [items, range]);
	const undated = column ? db.rows.filter((e) => !dateOf(e, column.id)) : [];
	const undatedCount = (db.calendar?.unread ?? 0) + undated.length;
	const colourColumn = schema.columns.find(
		(c) => c.type === "status" || c.type === "choice",
	);
	const optionOf = (entry: DbEntry) =>
		colourColumn?.options?.find((o) => o.id === entry.values[colourColumn.id]);
	/** neod gave only the first entries: from the last one's day on, a day may have more than are here. */
	const cutDay = (day: string) =>
		!!read?.more && read.until !== undefined && day >= read.until;
	/** A day by its name, with how many entries it has. */
	const dayName = (day: string) => {
		const count = byDay.get(day)?.length ?? 0;
		const counted = `${count} ${count === 1 ? "entry" : "entries"}`;
		const more = cutDay(day)
			? count
				? `at least ${counted}`
				: "not all entries shown"
			: count
				? counted
				: "";
		return [longDay(day), more].filter(Boolean).join(", ");
	};
	const notAll = (
		<p className="db-cal-none">Not all entries of this day are shown.</p>
	);

	const inMonth = (day: string) =>
		period === "week" || day.slice(0, 7) === anchor.slice(0, 7);
	const within = (day: string) => day >= range.from && day <= range.to;
	/** The day "New entry" means, and the one the arrows start from. */
	const home = inMonth(today) && within(today) ? today : firstOfShown();
	function firstOfShown() {
		return period === "week" ? range.from : `${anchor.slice(0, 7)}-01`;
	}
	const current = focused && within(focused) ? focused : home;
	const selected = picked && within(picked) && inMonth(picked) ? picked : home;

	// Another day has begun while this was open.
	const known = useRef(today);
	useEffect(() => {
		const timer = setInterval(() => setTick((n) => n + 1), 30_000);
		return () => clearInterval(timer);
	}, []);
	useEffect(() => {
		if (known.current === today) return;
		known.current = today;
		void store.reload();
	}, [today, store]);

	// Measured after every draw too: a banner above the weeks makes them lower without the calendar changing its size.
	const measure = useCallback(() => {
		const week = root.current?.querySelector<HTMLElement>(".db-cal-week");
		if (week?.clientHeight)
			setRoom(Math.max(2, Math.floor((week.clientHeight - HEAD) / LANE)));
	}, []);
	useLayoutEffect(measure);
	useEffect(() => {
		if (!root.current || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(root.current);
		return () => observer.disconnect();
	}, [measure]);

	useEffect(() => {
		const day = refocus.current;
		if (!day) return;
		const button = root.current?.querySelector<HTMLElement>(
			`[data-cal-day="${day}"]`,
		);
		if (button) {
			refocus.current = null;
			button.focus();
		}
	});

	const move = (id: string, days: number) => {
		const now = store.getSnapshot();
		const entry = now.entry(id);
		const date = column && entry && dateOf(entry, column.id);
		if (!column || !entry || entry.deletedAt !== null || !date) {
			toast("This was changed meanwhile.", { kind: "warn" });
			return;
		}
		if (!days) return;
		const value = movedBy(date, days, now.timeZone);
		set(entry, value);
	};
	const set = (entry: DbEntry, value: ReturnType<typeof movedBy>) => {
		if (!column) return;
		const day =
			typeof value.start === "string"
				? value.start
				: dayOfInstant(value.start, db.timeZone);
		const message = `Moved to ${shortDay(day)}`;
		if (
			props.change(
				[{ op: "entry.set", entry: entry.id, column: column.id, value }],
				message,
			)
		)
			setSaid(`${nameOf(entry)}: moved to ${shortDay(day)}.`);
	};
	/** "Move to…": the entry's first day becomes this one. */
	const moveTo = (id: string, day: string) => {
		const entry = store.getSnapshot().entry(id);
		const first = column && entry && firstDayOf(entry, column.id, db.timeZone);
		if (first) move(id, daysBetween(first, day));
		else if (entry) set(entry, { time: false, start: day });
		else toast("This was changed meanwhile.", { kind: "warn" });
	};

	const { drag, start, cancel } = useCardDrag({
		board: root,
		enabled: !locked && desktop,
		ghost,
		onDrop: (dropped) =>
			move(dropped.entry, daysBetween(dropped.from, dropped.to)),
	});
	const taken = useRef<string | null>(null);
	const dragged = drag ? db.entry(drag.entry) : undefined;
	const draggedValue =
		dragged && dragged.deletedAt === null && column
			? JSON.stringify(dragged.values[column.id])
			: undefined;
	useEffect(() => {
		if (!drag) {
			taken.current = null;
			return;
		}
		if (taken.current === null && draggedValue !== undefined)
			taken.current = draggedValue;
		else if (draggedValue !== taken.current) {
			cancel();
			toast("This was changed meanwhile.", { kind: "warn" });
		}
	}, [drag, draggedValue, cancel, toast]);

	const go = (day: string | null) => {
		setPicked(null);
		store.setCalendar({ anchor: day });
	};
	const step = (by: number) => go(stepAnchor(anchor, period, by));
	const show = (next: Period) => {
		if (next === period) return;
		// Who may not change the view, or cannot just now, sees it their way meanwhile.
		if (
			locked ||
			!props.change([
				{ op: "view.change", view: view.id, patch: { period: next } },
			])
		)
			store.setCalendar({ period: next });
		else store.setCalendar({ period: null });
	};

	/** A day of another month: the phone shows only one month's days as chosen. */
	const elsewhere = (day: string) =>
		!within(day) || (!desktop && period === "month" && !inMonth(day));
	/** Answers the day the arrows went to. */
	const keys = (event: KeyboardEvent<HTMLElement>, day: string) => {
		const steps: Record<string, number> = {
			ArrowLeft: -1,
			ArrowRight: 1,
			ArrowUp: -7,
			ArrowDown: 7,
		};
		if (event.key === "PageUp" || event.key === "PageDown") {
			event.preventDefault();
			const next = stepAnchor(day, period, event.key === "PageUp" ? -1 : 1);
			refocus.current = next;
			setFocused(next);
			go(next);
			return;
		}
		const by = steps[event.key];
		if (by === undefined || event.altKey || event.ctrlKey || event.metaKey)
			return;
		event.preventDefault();
		const next = addDays(day, by);
		if (props.onLeave && !within(next)) {
			props.onLeave(by < 0 ? "up" : "down");
			return;
		}
		refocus.current = next;
		setFocused(next);
		if (elsewhere(next)) go(next);
		return next;
	};

	const menu = (event: MouseEvent<HTMLElement>, entry: string) => {
		event.preventDefault();
		cancel();
		setPopup({
			kind: "entry",
			entry,
			day: byDayFirst(items, entry),
			anchor: event.currentTarget,
		});
	};
	/** The entry as drawn, else its day. */
	const focusEntry = (entry: string | undefined, day: string | undefined) =>
		focusSoon(() => calendarPlace(root.current, entry, day));
	const closePopup = () => {
		const closed = popup;
		setPopup(null);
		if (!closed) return;
		if (closed.anchor.isConnected)
			focusSoon(() => closed.anchor as HTMLElement);
		else if ("entry" in closed) focusEntry(closed.entry, closed.day);
		else focusEntry(undefined, undefined);
	};
	const open = (entry: string) => {
		setPopup(null);
		props.onOpen(entry);
	};

	const chooseColumn = (id: string, added?: DbColumn) => {
		setPopup(null);
		const commands: DbCommand[] = added
			? [{ op: "column.add", column: added }]
			: [];
		commands.push({ op: "view.change", view: view.id, patch: { dateBy: id } });
		const name = added?.name ?? schema.columns.find((c) => c.id === id)?.name;
		props.change(commands, `The calendar shows “${name}”`);
	};
	const addColumn = () => {
		const names = new Set([
			schema.titleName,
			...schema.columns.map((c) => c.name),
		]);
		let name = "Date";
		for (let n = 2; names.has(name); n++) name = `Date ${n}`;
		const added: DbColumn = { id: newDbId(), name, type: "date" };
		chooseColumn(added.id, added);
	};
	const dateColumns = schema.columns.filter((c) => c.type === "date");
	const chooser = (
		<div className="db-group-choice">
			{dateColumns.map((c, i) => (
				<button
					aria-current={c.id === column?.id || undefined}
					className="menu-item"
					data-autofocus={i === 0 || undefined}
					disabled={locked}
					key={c.id}
					onClick={() => chooseColumn(c.id)}
					type="button"
				>
					<span>Show by {c.name}</span>
				</button>
			))}
			<button
				className="menu-item"
				disabled={locked || schema.columns.length >= 50}
				onClick={addColumn}
				type="button"
			>
				<span>Add a “Date” column</span>
			</button>
		</div>
	);

	const why = readOnly
		? "You can only look here."
		: db.online
			? null
			: "You are offline: nothing can be changed just now.";

	if (!column)
		return (
			<div className="db-cal-ask">
				<p>
					<b>
						{found.problem === "gone"
							? "The column this calendar used was deleted."
							: found.problem === "type"
								? "The column this calendar used holds no dates any more."
								: "Which date places the entries?"}
					</b>
				</p>
				{locked ? <p className="dim t12">{why}</p> : null}
				{chooser}
			</div>
		);

	const timeOf = (entry: DbEntry) => {
		const date = dateOf(entry, column.id);
		return date?.time
			? formatClock(timeOfInstant(Number(date.start), db.timeZone))
			: "";
	};
	const reminderColumn = dbReminderColumn(context.schema);
	const ruleOf = (entry: DbEntry) =>
		reminderColumn ? entry.values[reminderColumn.id] : undefined;
	const openButton = (entry: DbEntry) => (
		<button
			aria-label={`Open ${nameOf(entry)}`}
			className="db-cal-open"
			data-cal-line={entry.id}
			onClick={() => open(entry.id)}
			type="button"
		>
			{timeOf(entry) ? <i>{timeOf(entry)}</i> : null}
			<span>{nameOf(entry)}</span>
			<ReminderSigns value={ruleOf(entry)} />
		</button>
	);
	const line = (entry: DbEntry, action = `Move ${nameOf(entry)} to…`) => {
		const option = optionOf(entry);
		return (
			<li className="db-cal-line" key={entry.id}>
				{openButton(entry)}
				{option ? (
					<span className={`db-choice db-c-${option.colour}`}>
						{option.name}
					</span>
				) : null}
				<Button
					aria-label={action}
					disabled={locked}
					icon="more-horizontal"
					iconOnly
					onClick={(event) =>
						setPopup({
							kind: "move",
							entry: entry.id,
							anchor: popup?.anchor ?? event.currentTarget,
						})
					}
					size="sm"
					variant="ghost"
				/>
			</li>
		);
	};

	const newOn = (day: string, main: boolean) =>
		locked || props.full ? null : (
			<button
				aria-label={`New entry on ${longDay(day)}`}
				className="db-cal-new"
				data-cal-new={main || undefined}
				onClick={() => props.onAdd(day)}
				tabIndex={main || !desktop ? undefined : -1}
				type="button"
			>
				+
			</button>
		);

	const chipLabel = (entry: DbEntry) => {
		const item = items.find((i) => i.entry.id === entry.id);
		const days =
			item &&
			(item.first === item.last
				? shortDay(item.first)
				: `${shortDay(item.first)} to ${shortDay(item.last)}`);
		return [
			days,
			timeOf(entry),
			...reminderSignWords(ruleOf(entry)),
			locked ? "" : "Shift and F10 moves it",
		]
			.filter(Boolean)
			.join(", ");
	};

	const weekRow = (week: string[]) => {
		const placed = layoutWeek(week, items);
		const lanes = Math.max(1, ...placed.map((p) => p.lane + 1));
		const cutDays = week.map(cutDay);
		const cut =
			period === "week"
				? { shown: placed, more: [] as number[] }
				: cutLanes(placed, room, cutDays);
		const rows =
			period === "week"
				? lanes
				: cutDays.includes(true)
					? room
					: Math.min(lanes, room);
		return (
			<div
				className="db-cal-week"
				key={week[0]}
				style={{
					gridTemplateRows: `${HEAD}px repeat(${rows}, ${period === "week" ? "auto" : `${LANE}px`}) minmax(0, 1fr)`,
				}}
			>
				{week.map((day, col) => (
					// biome-ignore lint/a11y/noStaticElementInteractions: the day's button and its "+" do the same
					<div
						className={clsx(
							"db-cal-day",
							!inMonth(day) && "is-out",
							day === today && "is-today",
							drag && drag.to === day && "is-over",
						)}
						data-day={day}
						data-lane={day}
						key={day}
						onDoubleClick={(event) => {
							if (
								event.target === event.currentTarget &&
								!locked &&
								!props.full
							)
								props.onAdd(day);
						}}
						style={{ gridColumn: col + 1 }}
					>
						<button
							aria-current={day === today ? "date" : undefined}
							aria-description={
								locked || props.full ? undefined : "Enter adds an entry"
							}
							aria-label={dayName(day)}
							className="db-cal-num"
							data-cal-day={day}
							onClick={(event) => {
								// The keyboard, not the mouse.
								if (event.detail === 0 && !locked && !props.full)
									props.onAdd(day);
							}}
							onFocus={() => setFocused(day)}
							onKeyDown={(event) => keys(event, day)}
							tabIndex={day === current ? 0 : -1}
							type="button"
						>
							{Number(day.slice(8))}
						</button>
						{newOn(day, day === home)}
					</div>
				))}
				{cut.shown.map((p) => {
					const option = optionOf(p.entry);
					return (
						<button
							aria-description={chipLabel(p.entry)}
							aria-label={`Open ${nameOf(p.entry)}`}
							className={clsx(
								"db-cal-ev",
								option ? `db-c-${option.colour}` : "is-plain",
								p.from && "is-from",
								p.to && "is-to",
								drag?.entry === p.entry.id && "is-dragged",
							)}
							data-card={p.entry.id}
							key={p.entry.id}
							onClick={() => open(p.entry.id)}
							onContextMenu={(event) => menu(event, p.entry.id)}
							onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
								const box = event.currentTarget.getBoundingClientRect();
								const into = box.width
									? Math.floor(
											((event.clientX - box.left) / box.width) * p.span,
										)
									: 0;
								start(event, {
									entry: p.entry.id,
									from: week[p.col + into] as string,
								});
							}}
							style={{
								gridColumn: `${p.col + 1} / span ${p.span}`,
								gridRow: p.lane + 2,
							}}
							title={nameOf(p.entry)}
							type="button"
						>
							{timeOf(p.entry) ? <i>{timeOf(p.entry)} </i> : null}
							{nameOf(p.entry)}
							<ReminderSigns value={ruleOf(p.entry)} />
						</button>
					);
				})}
				{week.map((day, col) => {
					const count = cut.more[col] ?? 0;
					const partly = cutDays[col];
					if (!count && !partly) return null;
					// A week draws all it has: the words go below the last of them.
					const below = Math.max(
						0,
						...placed
							.filter((p) => col >= p.col && col < p.col + p.span)
							.map((p) => p.lane + 1),
					);
					return (
						<button
							aria-label={
								!partly
									? `${count} more on ${longDay(day)}`
									: count
										? `At least ${count} more on ${longDay(day)}`
										: `Not all entries of ${longDay(day)} are shown`
							}
							className="db-cal-more"
							key={`more-${day}`}
							onClick={(event) =>
								setPopup({ kind: "day", day, anchor: event.currentTarget })
							}
							style={{
								gridColumn: col + 1,
								gridRow: period === "week" ? below + 2 : room + 1,
							}}
							type="button"
						>
							{count ? `+${count}` : ""}
							{partly ? "…" : ""}
						</button>
					);
				})}
			</div>
		);
	};

	const dayList = (day: string) => {
		const list = byDay.get(day) ?? [];
		return (
			<>
				<h4>
					{day === today ? "Today" : weekdayName(day)}, {shortDay(day)}
					{newOn(day, day === (period === "month" ? selected : home))}
				</h4>
				{list.length ? (
					<ul className="db-cal-list">{list.map((i) => line(i.entry))}</ul>
				) : cutDay(day) ? null : (
					<p className="db-cal-none">Nothing this day.</p>
				)}
				{cutDay(day) ? notAll : null}
			</>
		);
	};

	const names = range.weeks[0] as string[];
	const dows = (
		<div aria-hidden="true" className="db-cal-dows">
			{names.map((day) => (
				<span key={day}>{weekdayName(day)}</span>
			))}
		</div>
	);
	const month = !desktop && period === "month" && (
		<>
			{dows}
			<div className="db-cal-dots">
				{range.weeks.flat().map((day) => {
					const list = byDay.get(day) ?? [];
					return (
						<button
							aria-current={day === today ? "date" : undefined}
							aria-label={dayName(day)}
							aria-pressed={day === selected}
							className={clsx(
								"db-cal-dot",
								!inMonth(day) && "is-out",
								day === today && "is-today",
							)}
							data-cal-day={day}
							data-day={day}
							key={day}
							onClick={() => {
								if (inMonth(day)) setPicked(day);
								else {
									go(day);
									setPicked(day);
								}
							}}
							tabIndex={day === selected ? 0 : -1}
							onKeyDown={(event) => {
								const next = keys(event, day);
								if (next) setPicked(next);
							}}
							type="button"
						>
							<i>{Number(day.slice(8))}</i>
							<span>
								{list.slice(0, 3).map((i) => (
									<b
										className={
											optionOf(i.entry)
												? `db-c-${optionOf(i.entry)?.colour}`
												: "is-plain"
										}
										key={i.entry.id}
									/>
								))}
								{cutDay(day) ? "…" : null}
							</span>
						</button>
					);
				})}
			</div>
			<div className="db-cal-agenda">{dayList(selected)}</div>
		</>
	);

	const nothing = db.settled && read && byDay.size === 0;
	const span = period === "month" ? "month" : "week";
	const inPopup = (popup && "entry" in popup && db.entry(popup.entry)) || null;

	return (
		<div
			className={clsx("db-cal", `is-${period}`, drag && "is-dragging")}
			ref={root}
		>
			<div className="db-cal-bar">
				<h3 data-testid="cal-title">{periodTitle(anchor, period, firstDay)}</h3>
				<Button
					aria-label="Earlier"
					icon="chevron-left"
					iconOnly
					onClick={() => step(-1)}
					size="sm"
				/>
				<Button onClick={() => go(null)} size="sm">
					Today
				</Button>
				<Button
					aria-label="Later"
					icon="chevron-right"
					iconOnly
					onClick={() => step(1)}
					size="sm"
				/>
				<span className="db-cal-space" />
				{locked ? (
					<span className="db-cal-by">By “{column.name}”</span>
				) : (
					<button
						className="db-cal-by"
						onClick={(event) =>
							setPopup({ kind: "column", anchor: event.currentTarget })
						}
						type="button"
					>
						By “{column.name}”
					</button>
				)}
				{undatedCount ? (
					<button
						className="db-cal-by"
						onClick={(event) =>
							setPopup({ kind: "undated", anchor: event.currentTarget })
						}
						type="button"
					>
						{undatedCount.toLocaleString("en-GB")} without a date
					</button>
				) : null}
				<Segmented
					label="Month or week"
					onValueChange={(next) => show(next as Period)}
					options={[
						{ value: "month", label: "Month" },
						{ value: "week", label: "Week" },
					]}
					value={period}
				/>
			</div>
			{read?.more ? (
				<div className="db-offline">
					<Banner kind="warn">
						Only the first {read.given.toLocaleString("en-GB")} entries of this{" "}
						{span} are shown
						{read.until ? `, up to ${shortDay(read.until)}` : ""}. Filter or
						search to see the others
						{period === "month" ? ", or look at a week" : ""}.
					</Banner>
				</div>
			) : null}
			{db.unread ? (
				<p className="db-cal-none">
					This {span} cannot be read without a connection.
				</p>
			) : (
				<>
					{nothing ? (
						<p className="db-cal-none">
							{props.narrowed
								? `Nothing in this ${span} matches the filter or search.`
								: (db.stats?.live ?? 0) === 0
									? "No entries yet. Add one with the + of a day."
									: `Nothing in this ${span}.`}
						</p>
					) : null}
					{desktop ? (
						<div className="db-cal-grid">
							{dows}
							{range.weeks.map((week) => weekRow(week))}
						</div>
					) : (
						month || (
							<div className="db-cal-agenda">
								{range.weeks.flat().map((day) => (
									<div key={day}>{dayList(day)}</div>
								))}
							</div>
						)
					)}
				</>
			)}
			<p className="sr-only" role="status">
				{said}
			</p>
			{drag && dragged
				? createPortal(
						<div
							aria-hidden="true"
							className="db-cal-ghost"
							ref={ghost}
							style={
								{ "--w": `${Math.min(drag.width, 180)}px` } as CSSProperties
							}
						>
							{nameOf(dragged)}
						</div>,
						document.body,
					)
				: null}
			{popup ? (
				<CellPopup
					anchor={
						popup.anchor.isConnected
							? popup.anchor
							: (root.current as HTMLElement)
					}
					key={popup.kind}
					label={
						popup.kind === "day"
							? longDay(popup.day)
							: popup.kind === "undated"
								? "Without a date"
								: popup.kind === "column"
									? "Date column"
									: popup.kind === "move"
										? `Move ${inPopup ? nameOf(inPopup) : ""}`
										: inPopup
											? nameOf(inPopup)
											: "Entry"
					}
					onDismiss={closePopup}
				>
					{popup.kind === "column" ? (
						chooser
					) : popup.kind === "day" ? (
						<div className="db-cal-pop">
							<ul className="db-cal-list">
								{(byDay.get(popup.day) ?? []).map((i) => line(i.entry))}
							</ul>
							{cutDay(popup.day) ? notAll : null}
						</div>
					) : popup.kind === "undated" ? (
						<div className="db-cal-pop">
							<ul className="db-cal-list">
								{undated.map((e) => line(e, `Give ${nameOf(e)} a day`))}
							</ul>
							{db.calendar?.unread ? (
								<p className="dim t11 db-note">
									And {db.calendar.unread.toLocaleString("en-GB")} more. Filter
									or search to find them.
								</p>
							) : null}
							{why ? <p className="dim t11 db-note">{why}</p> : null}
						</div>
					) : !inPopup || inPopup.deletedAt !== null ? (
						<p className="db-note">This entry was deleted meanwhile.</p>
					) : popup.kind === "move" ? (
						<MiniMonth
							onPick={(day) => {
								const { entry } = popup;
								setPopup(null);
								moveTo(entry, day);
								focusEntry(entry, day);
							}}
							today={today}
							value={byDayFirst(items, popup.entry)}
						/>
					) : (
						<div className="db-group-choice">
							<button
								className="menu-item"
								data-autofocus
								onClick={() => open(popup.entry)}
								type="button"
							>
								<span>Open</span>
							</button>
							<button
								className="menu-item"
								disabled={locked}
								onClick={() => setPopup({ ...popup, kind: "move" })}
								type="button"
							>
								<span>Move to…</span>
							</button>
							{why ? <p className="dim t11 db-note">{why}</p> : null}
						</div>
					)}
				</CellPopup>
			) : null}
		</div>
	);
}

const byDayFirst = (items: readonly Dated[], entry: string) =>
	items.find((i) => i.entry.id === entry)?.first;

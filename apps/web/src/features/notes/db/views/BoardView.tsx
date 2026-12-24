// biome-ignore-all lint/a11y/noNoninteractiveElementInteractions: a card is dragged as a whole; its keys are on its button
// The board view: the entries as cards in the groups of one column. A card is moved with the pointer, with Alt and the
// arrows, or from its menu; each way makes one change, so that one Undo takes it back.
import {
	type DbColumn,
	type DbCommand,
	type DbEntry,
	type DbFilter,
	type DbSort,
	type DbView,
	orderBetween,
	TITLE_COLUMN,
} from "@neo/shared";
import clsx from "clsx";
import {
	type KeyboardEvent,
	memo,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Menu } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { deviceTimeZone } from "@/lib/format";
import { statusThing } from "../../things/source";
import { arrows } from "../CellEditor";
import { CellPopup } from "../CellPopup";
import { type CellContext, CellValue } from "../CellValue";
import { newDbId } from "../ids";
import { isShownType, type ShownColumn } from "../model";
import { moveBlocked } from "../query";
import type { DbSnapshot, DbStore } from "../store";
import {
	type BoardGroup,
	type BoardKey,
	boardColumn,
	dropCommands,
	groupKeys,
	groupName,
	groupsNow,
	newCardValues,
	withEmptyTarget,
} from "./board-model";
import { GroupChooser } from "./GroupChooser";
import { type CardDrag, useCardDrag } from "./use-card-drag";
import "./board.css";

const laneOf = (key: BoardKey) => key ?? "";
const keyOf = (lane: string): BoardKey => lane || null;
const number = (n: number) => n.toLocaleString("en-GB");

type Spot = { entry: string; lane: string };

/** Whether a card has something to say under this column. */
function filled(
	entry: DbEntry,
	column: DbColumn,
	context: CellContext,
): boolean {
	if (!isShownType(column.type)) return false;
	if (column.type === "status")
		return statusThing(context.schema, entry, column) !== null;
	const value = entry.values[column.id];
	if (column.type === "checkbox") return value === true;
	if (column.type === "choice")
		return !!column.options?.some((o) => o.id === value);
	if (Array.isArray(value)) return value.length > 0;
	return value !== undefined && value !== "";
}

type CardActions = {
	down(event: React.PointerEvent<HTMLElement>, spot: Spot): void;
	key(event: KeyboardEvent<HTMLButtonElement>, spot: Spot): void;
	focus(spot: Spot): void;
	open(entry: string): void;
	menu(spot: Spot, anchor: HTMLElement): void;
};

const Card = memo(function Card({
	entry,
	lane,
	columns,
	context,
	locked,
	tabbable,
	dragged,
	actions,
}: {
	entry: DbEntry;
	lane: string;
	columns: readonly ShownColumn[];
	context: CellContext;
	locked: boolean;
	tabbable: boolean;
	dragged: boolean;
	actions: CardActions;
}) {
	const spot = { entry: entry.id, lane };
	const values = columns.filter((c) => filled(entry, c, context));
	return (
		<li
			className={clsx("db-card", dragged && "is-dragged")}
			data-card={entry.id}
			onPointerDown={locked ? undefined : (event) => actions.down(event, spot)}
		>
			<div className="db-card-head">
				<b className="db-card-title">{entry.title}</b>
				{locked ? null : (
					<button
						aria-haspopup="dialog"
						aria-label={`Move ${entry.title} to…`}
						className="db-card-more"
						data-nodrag
						onClick={(event) => actions.menu(spot, event.currentTarget)}
						tabIndex={tabbable ? 0 : -1}
						type="button"
					>
						<Icon name="more-horizontal" size="sm" />
					</button>
				)}
			</div>
			{values.length ? (
				<div className="db-card-meta">
					{values.map((column) => (
						<span className="db-card-value" key={column.id} title={column.name}>
							{column.type === "checkbox" ? (
								<>
									<Icon name="check" size="xs" />
									{column.name}
								</>
							) : (
								<>
									{column.type === "number" ? (
										<span>{column.name}: </span>
									) : (
										<span className="sr-only">{column.name}: </span>
									)}
									{column.type === "date" ? (
										<Icon name="calendar" size="xs" />
									) : null}
									<CellValue column={column} context={context} entry={entry} />
								</>
							)}
						</span>
					))}
				</div>
			) : null}
			{/* Over the whole card, below its links and its menu. */}
			<button
				aria-label={`Open ${entry.title}`}
				className="db-card-open"
				data-cell={`${entry.id}:${TITLE_COLUMN}`}
				data-lane-of={lane}
				onClick={() => actions.open(entry.id)}
				onFocus={() => actions.focus(spot)}
				onKeyDown={(event) => actions.key(event, spot)}
				tabIndex={tabbable ? 0 : -1}
				type="button"
			/>
		</li>
	);
});

export type BoardViewProps = {
	store: DbStore;
	db: DbSnapshot;
	view: DbView;
	columns: readonly ShownColumn[];
	context: CellContext;
	sorts: readonly DbSort[] | undefined;
	/** A new card has to pass these. */
	filters: readonly (DbFilter | undefined)[];
	now(): number;
	locked: boolean;
	/** No new entries can be made. */
	full: boolean;
	/** The entry being typed in: its group is not folded away. */
	editing: string | undefined;
	onOpen(entry: string): void;
	/** Opens the field of a new card's name. */
	onTitle(entry: string): void;
	change(commands: DbCommand[], message?: string): boolean;
	onChoices(column: string, option: string, anchor: HTMLElement): void;
	onColumn(column: string): void;
	onStatus(): void;
	/** Below the groups: what is said when there is nothing. */
	children?: ReactNode;
};

export function BoardView(props: BoardViewProps) {
	const { store, db, view, context, sorts, locked, children } = props;
	const schema = context.schema;
	const toast = useToast();
	const board = useRef<HTMLDivElement>(null);
	const ghost = useRef<HTMLDivElement>(null);
	const [focus, setFocus] = useState<Spot | null>(null);
	const [said, setSaid] = useState("");
	const [menu, setMenu] = useState<(Spot & { anchor: HTMLElement }) | null>(
		null,
	);
	/** Folded groups opened by somebody who may not save that. */
	const [unfolded, setUnfolded] = useState<readonly string[]>([]);
	/** What a group's menu opens once it has closed. */
	const after = useRef<(() => void) | null>(null);
	/** The card that gets the keyboard back after it moved. */
	const refocus = useRef<Spot | null>(null);

	const found = boardColumn(schema, view);
	const column = found.problem ? undefined : found.column;
	const groups = useMemo(
		() =>
			column
				? groupsNow({
						schema,
						column,
						rows: db.rows,
						read: db.board,
						sorts,
						ctx: { ...context, timeZone: deviceTimeZone(), now: Date.now() },
						hideEmpty: view.hideEmptyGroups,
					})
				: [],
		[column, schema, db.rows, db.board, sorts, context, view.hideEmptyGroups],
	);

	// A status column or a checkbox says in the lane what it says; several choices also say where else a card stands.
	const cardColumns = useMemo(
		() =>
			props.columns.filter(
				(c) => !c.isTitle && (c.id !== column?.id || c.type === "choices"),
			),
		[props.columns, column?.id],
	);

	/** Why a card cannot be put at a place, in the words of the table. */
	const sorted = () =>
		moveBlocked(
			schema,
			{ ...view, groupBy: undefined },
			sorts as DbSort[] | undefined,
		);

	const move = (
		entry: string,
		from: BoardKey,
		to: BoardKey,
		index?: number,
	) => {
		const now = store.getSnapshot();
		const at = now.entry(entry);
		const by = now.schema?.columns.find((c) => c.id === column?.id);
		if (!by || !at || at.deletedAt !== null) {
			toast("This was changed meanwhile.", { kind: "warn" });
			return false;
		}
		if (by.type !== "checkbox" && to !== null)
			if (!by.options?.some((o) => o.id === to)) {
				toast("That choice was deleted meanwhile.", { kind: "warn" });
				return false;
			}
		const blocked = sorted();
		if (blocked && from === to) {
			toast(blocked, { kind: "warn" });
			return false;
		}
		const group = groups.find((g) => g.key === to);
		const commands = dropCommands({
			column: by,
			entry: at,
			from,
			to,
			cards: group?.entries ?? [],
			index,
			sorted: blocked !== null,
			more: group?.more ?? false,
		});
		if (!commands.length || !props.change(commands)) return false;
		setSaid(
			from === to
				? `${at.title} is now ${(index ?? 0) + 1} of ${number(group?.count ?? 1)} in ${groupName(by, to)}.`
				: `${at.title} is now in ${groupName(by, to)}.`,
		);
		return true;
	};

	const { drag, start, cancel } = useCardDrag({
		board,
		enabled: !locked,
		ghost,
		onDrop: (dropped: CardDrag & { to: string }) => {
			const moved = move(
				dropped.entry,
				keyOf(dropped.from),
				keyOf(dropped.to),
				dropped.index,
			);
			// The group that stood last as a target has an entry now and stands first: the card stays in sight.
			const added = !groups.some((g) => laneOf(g.key) === dropped.to);
			if (moved && added && board.current) board.current.scrollLeft = 0;
		},
	});
	/** As drawn: while a card is dragged also the empty group it can be cleared in. */
	const lanes = drag && column ? withEmptyTarget(groups, column) : groups;

	// What is dragged was changed under one's hand: the card is where the data says, and that is said.
	const title = useRef("");
	useEffect(() => {
		if (!drag) return;
		const give = (words: string) => {
			cancel();
			toast(words, { kind: "warn" });
		};
		if (!db.online) return give("Not moved: you are offline.");
		const entry = db.entry(drag.entry);
		if (!column) return give("The column of this board was deleted meanwhile.");
		if (!entry || entry.deletedAt !== null) {
			cancel();
			const name = title.current;
			void store.show(drag.entry).then(() => {
				const at = store.getSnapshot().entry(drag.entry);
				toast(
					!at || at.deletedAt !== null
						? `“${name}” was deleted meanwhile.`
						: `“${name}” was moved meanwhile.`,
					{ kind: "warn" },
				);
			});
			return;
		}
		title.current = entry.title;
		const from = keyOf(drag.from);
		if (!groupKeys(column, entry).includes(from))
			give(
				from === null ||
					column.type === "checkbox" ||
					column.options?.some((o) => o.id === from)
					? `“${entry.title}” was moved meanwhile.`
					: "That choice was deleted meanwhile.",
			);
	}, [drag, db, column, cancel, store, toast]);

	const spotElement = (spot: Spot) =>
		board.current?.querySelector<HTMLElement>(
			`[data-cell="${spot.entry}:${TITLE_COLUMN}"][data-lane-of="${spot.lane}"]`,
		);

	useLayoutEffect(() => {
		const spot = refocus.current;
		if (!spot) return;
		// Once: a card moved into a folded group is not drawn, and takes the keyboard back no more.
		refocus.current = null;
		const element = spotElement(spot);
		if (!element) return;
		element.focus();
		setFocus(spot);
	});

	/** The card that is in the tab order: the focused one, or the first. */
	const all = groups.flatMap((g) =>
		g.entries.map((e) => ({ entry: e.id, lane: laneOf(g.key) })),
	);
	const current =
		all.find((s) => s.entry === focus?.entry && s.lane === focus.lane) ??
		all.find((s) => s.entry === focus?.entry) ??
		all[0];

	const keys = (event: KeyboardEvent<HTMLButtonElement>, spot: Spot) => {
		const at = groups.findIndex((g) => laneOf(g.key) === spot.lane);
		const group = groups[at];
		if (!group) return;
		const row = group.entries.findIndex((e) => e.id === spot.entry);
		if (
			event.key === "ContextMenu" ||
			(event.shiftKey && event.key === "F10")
		) {
			event.preventDefault();
			if (!locked) setMenu({ ...spot, anchor: event.currentTarget });
			return;
		}
		const side = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
		const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
		if (event.altKey) {
			if (!side && !step) return;
			event.preventDefault();
			if (locked) return;
			if (step) {
				const to = row + step;
				if (to < 0 || to >= group.entries.length) return;
				if (move(spot.entry, group.key, group.key, to)) refocus.current = spot;
			} else {
				const next = groups[at + (side as number)];
				if (next && move(spot.entry, group.key, next.key))
					refocus.current = { entry: spot.entry, lane: laneOf(next.key) };
			}
			return;
		}
		if (event.ctrlKey || event.metaKey) return;
		let to: Spot | undefined;
		if (step) {
			const entry = group.entries[row + step];
			if (entry) to = { entry: entry.id, lane: spot.lane };
		} else if (side) {
			for (let i = at + side; groups[i]; i += side) {
				const next = groups[i] as BoardGroup;
				const entry = next.entries[Math.min(row, next.entries.length - 1)];
				if (!entry) continue;
				to = { entry: entry.id, lane: laneOf(next.key) };
				break;
			}
		} else return;
		event.preventDefault();
		if (to) spotElement(to)?.focus();
	};

	// One object for every card, so that a card is drawn again only when it changed itself.
	const actions = useRef<CardActions>(null as never);
	const handlers: CardActions = {
		down: (event, spot) => {
			title.current = db.entry(spot.entry)?.title ?? "";
			start(event, { entry: spot.entry, from: spot.lane });
		},
		key: keys,
		focus: setFocus,
		open: props.onOpen,
		menu: (spot, anchor) => setMenu({ ...spot, anchor }),
	};
	const latest = useRef(handlers);
	latest.current = handlers;
	actions.current ??= {
		down: (e, s) => latest.current.down(e, s),
		key: (e, s) => latest.current.key(e, s),
		focus: (s) => latest.current.focus(s),
		open: (id) => latest.current.open(id),
		menu: (s, a) => latest.current.menu(s, a),
	};

	const add = (group: BoardGroup) => {
		if (!column) return;
		const now = props.now();
		// With entries not read yet, or filtered out, the last key is not known: one by the clock comes after all.
		const unsure =
			db.hasMore ||
			db.board?.groups.some((g) => g.next !== null) ||
			props.filters.some((f) => f?.conditions.length) ||
			db.query.search;
		const last = db.rows.reduce<string | null>(
			(max, e) => (max === null || e.sort > max ? e.sort : max),
			null,
		);
		const id = newDbId();
		const added = store.send([
			{
				op: "entry.add",
				entry: {
					id,
					title: "New entry",
					values: newCardValues(
						schema,
						column,
						group.key,
						props.filters,
						context.today,
					),
					sort: unsure
						? `y${now.toString(36).padStart(9, "0")}1`
						: orderBetween(last, null),
					createdAt: now,
					deletedAt: null,
					pageId: null,
				},
			},
		]);
		if (!added) return;
		store.hold(id);
		setFocus({ entry: id, lane: laneOf(group.key) });
		props.onTitle(id);
	};

	const fold = (lane: string, away: boolean) => {
		const collapsed = (view.collapsed ?? []).filter((k) => k !== lane);
		if (away) {
			setUnfolded((now) => now.filter((k) => k !== lane));
			collapsed.push(lane);
		}
		if (locked) setUnfolded((now) => (away ? now : [...now, lane]));
		else
			props.change([
				{
					op: "view.change",
					view: view.id,
					patch: { collapsed: collapsed.length ? collapsed : null },
				},
			]);
	};

	if (found.problem)
		return (
			<div className="db-board scroll-thin">
				<div className="db-board-state">
					<h3>
						{found.problem === "none"
							? "Choose the column this board groups by"
							: found.problem === "gone"
								? "The column this board was grouped by is gone"
								: `“${found.column?.name}” cannot be grouped by`}
					</h3>
					<p>
						{found.problem === "type"
							? "Its type was changed. A board needs a column with choices or a tick."
							: "The entries are all still there."}
					</p>
					{locked ? null : (
						<GroupChooser
							onColumn={props.onColumn}
							onStatus={props.onStatus}
							schema={schema}
						/>
					)}
				</div>
			</div>
		);
	if (db.unread) return <div className="db-board scroll-thin">{children}</div>;
	if (!db.settled)
		return (
			<div className="db-board db-board-state">
				<Skeleton kind="rows" lines={4} />
			</div>
		);

	const by = column as DbColumn;
	const dragged = drag ? db.entry(drag.entry) : undefined;
	const blocked = drag ? sorted() : null;
	const menuEntry = menu ? db.entry(menu.entry) : undefined;
	const menuGroup = menu && groups.find((g) => laneOf(g.key) === menu.lane);
	const targets: BoardKey[] =
		by.type === "checkbox"
			? ["false", "true"]
			: [null, ...(by.options ?? []).map((o) => o.id)];

	const menuItem = (
		label: ReactNode,
		onClick: () => void,
		more: { first?: boolean; off?: boolean; key?: string } = {},
	) => (
		<button
			aria-disabled={more.off || undefined}
			className="menu-item"
			data-autofocus={more.first || undefined}
			key={more.key}
			onClick={() => {
				if (more.off) return;
				setMenu(null);
				onClick();
			}}
			role="option"
			type="button"
		>
			{label}
		</button>
	);

	return (
		<>
			<div
				className={clsx("db-board scroll-thin", drag && "is-dragging")}
				// Alt with the arrows moves a card here.
				data-wm-alt-keys={locked ? undefined : ""}
				ref={board}
			>
				<div className="db-lanes">
					{lanes.map((group) => {
						const lane = laneOf(group.key);
						const folded =
							!!view.collapsed?.includes(lane) &&
							!unfolded.includes(lane) &&
							!group.entries.some((e) => e.id === props.editing);
						const over = drag?.to === lane;
						const count = number(group.count);
						if (folded)
							return (
								<section
									aria-label={group.name}
									className={clsx("db-lane is-folded", over && "is-over")}
									data-folded
									data-lane={lane}
									key={lane}
								>
									<button
										aria-label={`Unfold ${group.name}, ${count} ${group.count === 1 ? "entry" : "entries"}`}
										onClick={() => fold(lane, false)}
										type="button"
									>
										<span className="db-lane-count">{count}</span>
										<span className="db-lane-turned">{group.name}</span>
									</button>
								</section>
							);
						/** Where the dragged card would go, among the others. */
						let others = 0;
						const marker = over && !blocked ? drag?.index : undefined;
						const drop = (
							<li aria-hidden="true" className="db-drop" key="drop" />
						);
						const cards: ReactNode[] = [];
						for (const entry of group.entries) {
							const itself = entry.id === drag?.entry;
							if (!itself && others++ === marker) cards.push(drop);
							cards.push(
								<Card
									actions={actions.current}
									columns={cardColumns}
									context={context}
									dragged={itself && drag?.from === lane}
									entry={entry}
									key={entry.id}
									lane={lane}
									locked={locked}
									tabbable={
										current?.entry === entry.id && current.lane === lane
									}
								/>,
							);
						}
						if (others === marker) cards.push(drop);
						return (
							<section
								aria-label={group.name}
								className={clsx("db-lane", over && "is-over")}
								data-lane={lane}
								key={lane}
							>
								<header className="db-lane-head">
									<h4>
										<span
											className={
												group.colour
													? `db-choice db-c-${group.colour}`
													: "db-lane-name"
											}
										>
											{group.name}
										</span>
										<span className="db-lane-count">{count}</span>
									</h4>
									{locked ? null : (
										<Menu
											align="end"
											items={[
												...(by.type !== "checkbox" && group.key !== null
													? [
															{
																label: "Rename, colour, order or delete…",
																icon: "edit" as const,
																onSelect: () => {
																	const option = group.key as string;
																	after.current = () => {
																		const anchor =
																			board.current?.querySelector<HTMLElement>(
																				`[data-lane="${lane}"] .db-lane-head button`,
																			);
																		if (anchor)
																			props.onChoices(by.id, option, anchor);
																	};
																},
															},
														]
													: []),
												{
													label: "Fold this group",
													icon: "chevron-left" as const,
													onSelect: () => fold(lane, true),
												},
											]}
											label={`Group menu of ${group.name}`}
											onCloseAutoFocus={(event) => {
												const next = after.current;
												after.current = null;
												if (!next) return;
												// What opens now keeps the keyboard.
												event.preventDefault();
												setTimeout(next, 0);
											}}
											trigger={
												<button
													aria-label={`Group menu of ${group.name}`}
													className="db-lane-more"
													type="button"
												>
													<Icon name="more-horizontal" size="sm" />
												</button>
											}
										/>
									)}
								</header>
								{blocked && over && drag?.from === lane ? (
									<p className="db-lane-note">{blocked}</p>
								) : null}
								<ul className="db-cards">{cards}</ul>
								{group.more ? (
									<div className="db-lane-load">
										<span>
											Showing {number(group.entries.length)} of {count}
										</span>
										<Button
											aria-label={`Load more in ${group.name}`}
											disabled={!db.online}
											loading={db.loadingGroups.has(group.key)}
											onClick={() => void store.loadGroup(group.key)}
											size="sm"
										>
											Load more
										</Button>
									</div>
								) : null}
								{locked || props.full ? null : (
									<button
										aria-label={`New in ${group.name}`}
										className="db-newcard"
										onClick={() => add(group)}
										type="button"
									>
										+ New
									</button>
								)}
							</section>
						);
					})}
				</div>
				{children}
			</div>
			<p className="sr-only" role="status">
				{said}
			</p>
			{drag && dragged
				? createPortal(
						<div
							aria-hidden="true"
							className="db-ghost"
							ref={ghost}
							style={{ width: drag.width || undefined }}
						>
							<b>{dragged.title}</b>
						</div>,
						document.body,
					)
				: null}
			{menu && menuEntry && menuGroup ? (
				<CellPopup
					anchor={
						menu.anchor.isConnected
							? menu.anchor
							: (board.current as HTMLElement)
					}
					key={`${menu.entry}:${menu.lane}`}
					label={`Move ${menuEntry.title}`}
					onDismiss={(reason) => {
						setMenu(null);
						if (reason === "escape") spotElement(menu)?.focus();
					}}
				>
					<div
						aria-label="Move to"
						onKeyDown={arrows}
						role="listbox"
						tabIndex={-1}
					>
						<div aria-hidden="true" className="menu-h">
							Move to
						</div>
						{targets
							.filter((key) => key !== menuGroup.key)
							.map((key, i) =>
								menuItem(
									<span
										className={
											key !== null && by.type !== "checkbox"
												? `db-choice db-c-${by.options?.find((o) => o.id === key)?.colour}`
												: undefined
										}
									>
										{groupName(by, key)}
									</span>,
									() => {
										if (move(menu.entry, menuGroup.key, key))
											refocus.current = {
												entry: menu.entry,
												lane: laneOf(key),
											};
									},
									{ first: i === 0, key: laneOf(key) },
								),
							)}
						<div className="menu-sep" />
						{(
							[
								["Up", "arrow-up", -1],
								["Down", "arrow-down", 1],
							] as const
						).map(([label, icon, step]) => {
							const to =
								menuGroup.entries.findIndex((e) => e.id === menu.entry) + step;
							return menuItem(
								<>
									<Icon name={icon} />
									<span>{label}</span>
								</>,
								() => move(menu.entry, menuGroup.key, menuGroup.key, to),
								{
									off:
										sorted() !== null ||
										to < 0 ||
										to >= menuGroup.entries.length,
									key: label,
								},
							);
						})}
						{menuItem(
							<>
								<Icon name="arrow-up-right" />
								<span>Open</span>
							</>,
							() => props.onOpen(menu.entry),
							{ key: "open" },
						)}
					</div>
					{sorted() ? <p className="dim t11 db-note">{sorted()}</p> : null}
				</CellPopup>
			) : null}
		</>
	);
}

// biome-ignore-all lint/a11y/noNoninteractiveElementToInteractiveRole: the ARIA grid pattern on a real table
// The table as an ARIA grid: one tab stop, the arrows move, Enter or F2 edits, Space ticks, Delete empties a cell.
import { type DbEntry, TITLE_COLUMN } from "@neo/shared";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { type CellContext, CellValue } from "./CellValue";
import {
	isEditableType,
	MAX_WIDTH,
	MIN_WIDTH,
	moveCell,
	type ShownColumn,
	sumLabel,
	typeInfo,
} from "./model";
import { useRowWindow } from "./useRowWindow";

export type CellRef = { entry: string; column: string };

/** What stands below one column. */
export type Foot = { fn: string; value: number | undefined };

/** The "entry" of a header: no entry has an empty id. */
const HEAD = "";

export const cellKey = (ref: CellRef) => `${ref.entry}:${ref.column}`;

export function DbTable({
	name,
	columns,
	rows,
	total,
	context,
	readOnly,
	onEdit,
	onOpen,
	titleOpens,
	onToggle,
	onClear,
	addRow,
	foot,
	onFoot,
	onMove,
	onRow,
	openColumn,
	onColumn,
	onWidth,
	addColumn,
	keep,
	onLeave,
}: {
	/** An arrow past the first or last row, where the table is part of something larger (a note). */
	onLeave?: (to: "up" | "down") => void;
	/** Entries that are drawn also when scrolled far away: the one being typed in, the one in the panel. */
	keep?: readonly string[];
	name: string;
	columns: readonly ShownColumn[];
	rows: readonly DbEntry[];
	total: number;
	context: CellContext;
	readOnly: boolean;
	onEdit(cell: CellRef): void;
	/** The entry of a cell, in the panel. */
	onOpen(cell: CellRef): void;
	/** On the phone a tap on the name opens the entry, where the name can be changed. */
	titleOpens?: boolean;
	/** A checkbox. */
	onToggle(cell: CellRef): void;
	onClear(cell: CellRef): void;
	/** The "New entry" line below the last row. */
	addRow: ReactNode;
	/** By column reference. */
	foot: Record<string, Foot>;
	/** A click below a column; without it there is nothing to choose. */
	onFoot?: (column: string, anchor: HTMLElement) => void;
	/** Moves an entry to another place of the ones shown; without it there is no moving. */
	onMove?: (entry: string, to: number) => void;
	/** The menu of an entry's place. */
	onRow?: (entry: string, anchor: HTMLElement) => void;
	/** The column whose popup is open. */
	openColumn?: string;
	/** Opens a column's popup. */
	onColumn(column: string): void;
	/** A width dragged with the mouse. */
	onWidth(column: string, width: number): void;
	/** The "+" after the last column. */
	addColumn: ReactNode;
}) {
	const grid = useRef<HTMLTableElement>(null);
	const [focus, setFocus] = useState<CellRef | null>(null);
	const [drag, setDrag] = useState<{ column: string; width: number } | null>(
		null,
	);
	const dragFrom = useRef({ x: 0, width: 0 });
	const widthOf = (column: ShownColumn) =>
		drag?.column === column.id ? drag.width : column.width;
	const focusOn = (ref: CellRef) => {
		setFocus(ref);
		const cell = grid.current?.querySelector<HTMLElement>(
			`[data-cell="${cellKey(ref)}"]`,
		);
		if (cell) cell.focus();
		else wanted.current = cellKey(ref);
	};
	/** A row being dragged, and where it would go. */
	const [dragged, setDragged] = useState<{ entry: string; to: number } | null>(
		null,
	);
	const press = useRef<{ x: number; y: number; moved: boolean } | null>(null);
	/** The focused cell or header, to give the focus back when rows move or leave. */
	const focused = useRef<{ element: HTMLElement; row: number } | null>(null);
	const movedByKey = useRef(false);
	// By id, so that rows another device adds or moves do not shift the focus to another cell.
	const current: CellRef | null =
		focus &&
		(focus.entry === HEAD
			? !readOnly
			: rows.some((r) => r.id === focus.entry)) &&
		columns.some((c) => c.id === focus.column)
			? focus
			: rows[0] && columns[0]
				? { entry: rows[0].id, column: columns[0].id }
				: !readOnly && columns[0]
					? { entry: HEAD, column: columns[0].id }
					: null;

	const kept = [current?.entry, dragged?.entry, ...(keep ?? [])].flatMap(
		(id) => (id ? rows.findIndex((r) => r.id === id) : []),
	);
	const drawn = useRowWindow(grid, rows.length, kept);
	/** A cell that was asked for before its row was drawn. */
	const wanted = useRef<string | null>(null);
	useLayoutEffect(() => {
		if (!wanted.current) return;
		const cell = grid.current?.querySelector<HTMLElement>(
			`[data-cell="${wanted.current}"]`,
		);
		if (!cell) return;
		wanted.current = null;
		cell.focus();
	});

	// A focused cell whose row moved or left loses the focus without saying so: give it to the same entry, or to the
	// one that is now in its place.
	useLayoutEffect(() => {
		const at = focused.current;
		const byKey = movedByKey.current;
		movedByKey.current = false;
		if (!at || document.activeElement !== document.body) return;
		if (at.element.isConnected && !byKey) return;
		const column = at.element.dataset.cell?.split(":")[1];
		const same = grid.current?.querySelector<HTMLElement>(
			`[data-cell="${at.element.dataset.cell}"]`,
		);
		const row = rows[Math.min(at.row, rows.length - 1)];
		const next =
			same ??
			(row &&
				grid.current?.querySelector<HTMLElement>(
					`[data-cell="${cellKey({ entry: row.id, column: column ?? "" })}"]`,
				));
		next?.focus();
	}, [rows]);

	/** The row under the pointer. */
	const rowAt = (x: number, y: number): number | null => {
		const row = document
			.elementFromPoint?.(x, y)
			?.closest<HTMLElement>("tr[data-row]");
		return row && grid.current?.contains(row) ? Number(row.dataset.row) : null;
	};

	const activate = (ref: CellRef, column: ShownColumn) => {
		// Nothing to change here: the title still opens its entry.
		if (readOnly && column.isTitle) return onOpen(ref);
		// A thing and its status have a card with "Open", for whoever only looks too.
		if (column.type === "status" || (readOnly && column.type === "thing"))
			return onEdit(ref);
		if (readOnly || !isEditableType(column.type)) return;
		if (column.type === "checkbox") onToggle(ref);
		else onEdit(ref);
	};

	const onKeyDown = (
		event: KeyboardEvent<HTMLTableCellElement>,
		row: number,
		col: number,
		ref: CellRef,
		column: ShownColumn,
	) => {
		// A button inside the cell has keys of its own.
		if (event.target !== event.currentTarget) return;
		if (event.shiftKey && event.key === "Enter") {
			event.preventDefault();
			onOpen(ref);
			return;
		}
		if (event.altKey) {
			if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
			if (!onMove) return;
			event.preventDefault();
			movedByKey.current = true;
			onMove(ref.entry, row + (event.key === "ArrowUp" ? -1 : 1));
			return;
		}
		if (event.key === "ArrowUp" && row === 0 && !readOnly) {
			event.preventDefault();
			focusOn({ entry: HEAD, column: ref.column });
			return;
		}
		const past =
			event.key === "ArrowUp" && row === 0
				? "up"
				: event.key === "ArrowDown" && row === rows.length - 1
					? "down"
					: null;
		if (past && onLeave && !event.ctrlKey && !event.metaKey) {
			event.preventDefault();
			onLeave(past);
			return;
		}
		const to = moveCell(
			{ row, col },
			event.key,
			event.ctrlKey || event.metaKey,
			{ rows: rows.length, cols: columns.length },
		);
		if (to) {
			event.preventDefault();
			focusOn({
				entry: (rows[to.row] as DbEntry).id,
				column: (columns[to.col] as ShownColumn).id,
			});
			return;
		}
		if (event.ctrlKey || event.metaKey) return;
		if (event.key === "Enter" || event.key === "F2") {
			event.preventDefault();
			activate(ref, column);
		} else if (event.key === " ") {
			event.preventDefault();
			if (column.type === "checkbox") activate(ref, column);
		} else if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			if (!readOnly && !column.isTitle && isEditableType(column.type))
				onClear(ref);
		}
	};

	const onHeadKeyDown = (
		event: KeyboardEvent<HTMLButtonElement>,
		col: number,
	) => {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		const column = columns[col] as ShownColumn;
		let next: CellRef | null = null;
		if (event.key === "ArrowDown" && rows[0])
			next = { entry: rows[0].id, column: column.id };
		const to = { ArrowLeft: col - 1, ArrowRight: col + 1 }[event.key];
		const beside = columns[to ?? -1];
		if (beside) next = { entry: HEAD, column: beside.id };
		if (event.key === "Home" && columns[0])
			next = { entry: HEAD, column: columns[0].id };
		const last = columns.at(-1);
		if (event.key === "End" && last) next = { entry: HEAD, column: last.id };
		if (!next) {
			if (event.key === "ArrowUp" && onLeave) {
				event.preventDefault();
				onLeave("up");
			}
			return;
		}
		event.preventDefault();
		focusOn(next);
	};

	const onClick = (
		event: MouseEvent<HTMLTableCellElement>,
		ref: CellRef,
		column: ShownColumn,
	) => {
		setFocus(ref);
		// A link in the cell leads where it says.
		if ((event.target as Element).closest("a")) return;
		event.currentTarget.focus();
		if (column.isTitle && titleOpens) onOpen(ref);
		// Looking is no reason to open an entry from here: that is what "Open" is for.
		else if (!(readOnly && column.isTitle)) activate(ref, column);
	};

	return (
		<table
			// Alt with the arrows moves a row here: the desktop's own keys stay away.
			data-wm-alt-keys={onMove ? "" : undefined}
			onCopy={(event) => {
				// Marked text is copied as it is; else the focused cell.
				if (window.getSelection()?.toString()) return;
				const cell = (event.target as Element).closest("td[data-cell]");
				// A cell with more than its words on it says which of them are meant.
				const text =
					cell?.querySelector<HTMLElement>("[data-copy]")?.dataset.copy ??
					cell?.querySelector(".db-cell")?.textContent;
				if (!text) return;
				event.preventDefault();
				event.clipboardData.setData("text/plain", text);
			}}
			onBlur={(event) => {
				const to = event.relatedTarget as Node | null;
				if (to && !event.currentTarget.contains(to)) focused.current = null;
			}}
			onFocus={(event) => {
				const element = (event.target as Element).closest<HTMLElement>(
					"td[data-cell]",
				);
				focused.current = element && {
					element,
					row: Number(element.parentElement?.dataset.row ?? 0),
				};
			}}
			aria-label={name}
			aria-readonly={readOnly || undefined}
			aria-rowcount={total + 1}
			className="db-table"
			ref={grid}
			role="grid"
		>
			<thead>
				<tr aria-rowindex={1}>
					{columns.map((column, col) => {
						const label = (
							<>
								<Icon
									name={column.isTitle ? "type" : typeInfo(column.type).icon}
									size="xs"
								/>
								<span className="truncate">{column.name}</span>
							</>
						);
						const style = { width: widthOf(column) };
						return (
							<th key={column.id} scope="col">
								{readOnly ? (
									<div className="db-th" style={style}>
										{label}
									</div>
								) : (
									<>
										<button
											aria-expanded={openColumn === column.id}
											aria-haspopup="dialog"
											className="db-th"
											data-cell={cellKey({ entry: HEAD, column: column.id })}
											onClick={() => {
												setFocus({ entry: HEAD, column: column.id });
												onColumn(column.id);
											}}
											onFocus={() =>
												setFocus({ entry: HEAD, column: column.id })
											}
											onKeyDown={(event) => onHeadKeyDown(event, col)}
											style={style}
											tabIndex={
												current?.entry === HEAD && current.column === column.id
													? 0
													: -1
											}
											type="button"
										>
											{label}
										</button>
										{/* The mouse's way; the column's menu has Wider and Narrower. */}
										<span
											aria-hidden="true"
											className="db-grip"
											onPointerCancel={() => setDrag(null)}
											onPointerDown={(event) => {
												if (event.button !== 0) return;
												event.preventDefault();
												event.currentTarget.setPointerCapture?.(
													event.pointerId,
												);
												dragFrom.current = {
													x: event.clientX,
													width: column.width,
												};
												setDrag({ column: column.id, width: column.width });
											}}
											onPointerMove={(event) => {
												if (drag?.column !== column.id) return;
												const { x, width } = dragFrom.current;
												setDrag({
													column: column.id,
													width: Math.max(
														MIN_WIDTH,
														Math.min(MAX_WIDTH, width + event.clientX - x),
													),
												});
											}}
											onPointerUp={() => {
												if (drag?.column !== column.id) return;
												setDrag(null);
												if (drag.width !== column.width)
													onWidth(column.id, drag.width);
											}}
										/>
									</>
								)}
							</th>
						);
					})}
					{addColumn ? (
						<th className="db-fill">{addColumn}</th>
					) : (
						// biome-ignore lint/a11y/noAriaHiddenOnFocusable: an empty header cell that only takes up room
						<th aria-hidden="true" className="db-fill" />
					)}
				</tr>
			</thead>
			<tbody>
				{drawn.parts.map((part) => {
					if (!("row" in part))
						return (
							// biome-ignore lint/a11y/noAriaHiddenOnFocusable: only room, nothing to reach
							<tr aria-hidden="true" key={`gap-${part.after}`}>
								<td
									className="db-gap"
									colSpan={columns.length + 1}
									style={{ height: part.gap * drawn.height }}
								/>
							</tr>
						);
					const row = part.row;
					const entry = rows[row] as DbEntry;
					return (
						<tr
							aria-rowindex={row + 2}
							className={clsx(
								dragged?.entry === entry.id && "is-dragged",
								dragged && dragged.to === row && "is-drop",
							)}
							data-row={row}
							key={entry.id}
						>
							{columns.map((column, col) => {
								const ref = { entry: entry.id, column: column.id };
								const tab =
									current?.entry === ref.entry && current.column === ref.column;
								return (
									<td
										aria-readonly={
											readOnly || !isEditableType(column.type) || undefined
										}
										className={clsx(
											column.isTitle && "db-title",
											column.type === "number" && "db-num",
										)}
										data-cell={cellKey(ref)}
										key={column.id}
										onClick={(event) => onClick(event, ref, column)}
										onFocus={() => setFocus(ref)}
										onKeyDown={(event) =>
											onKeyDown(event, row, col, ref, column)
										}
										role="gridcell"
										tabIndex={tab ? 0 : -1}
									>
										<div className="db-cell" style={{ width: widthOf(column) }}>
											{column.id === TITLE_COLUMN && onRow ? (
												<button
													aria-haspopup="dialog"
													aria-label={`Move ${entry.title}`}
													className="db-move"
													onClick={(event) => {
														event.stopPropagation();
														// The end of a drag is no click.
														if (press.current?.moved) return;
														onRow(entry.id, event.currentTarget);
													}}
													onPointerCancel={() => setDragged(null)}
													onPointerDown={(event) => {
														if (event.button !== 0) return;
														press.current = {
															x: event.clientX,
															y: event.clientY,
															moved: false,
														};
														event.currentTarget.setPointerCapture?.(
															event.pointerId,
														);
													}}
													onPointerMove={(event) => {
														const from = press.current;
														if (!from || event.buttons === 0 || !onMove) return;
														from.moved ||=
															Math.abs(event.clientY - from.y) > 4 ||
															Math.abs(event.clientX - from.x) > 4;
														if (!from.moved) return;
														const to = rowAt(event.clientX, event.clientY);
														if (to !== null)
															setDragged({ entry: entry.id, to });
													}}
													onPointerUp={() => {
														if (dragged && press.current?.moved)
															onMove?.(dragged.entry, dragged.to);
														setDragged(null);
													}}
													tabIndex={-1}
													type="button"
												>
													<Icon name="more-vertical" size="xs" />
												</button>
											) : null}
											<CellValue
												column={column}
												context={context}
												entry={entry}
											/>
											{column.id === TITLE_COLUMN ? (
												<button
													aria-haspopup="dialog"
													aria-keyshortcuts="Shift+Enter"
													aria-label={`Open ${entry.title}`}
													className="db-open"
													onClick={(event) => {
														event.stopPropagation();
														setFocus(ref);
														onOpen(ref);
													}}
													tabIndex={-1}
													type="button"
												/>
											) : null}
										</div>
									</td>
								);
							})}
							<td aria-hidden="true" className="db-fill" />
						</tr>
					);
				})}
				{addRow ? (
					<tr className="db-add">
						<td colSpan={columns.length + 1}>{addRow}</td>
					</tr>
				) : null}
			</tbody>
			{rows.length === 0 ? null : (
				<tfoot>
					<tr>
						{columns.map((column) => {
							const at = foot[column.id];
							const sum =
								at?.value === undefined ? null : sumLabel(at.fn, at.value);
							const text = sum && (
								<>
									{sum.label} <b>{sum.value}</b>
								</>
							);
							return (
								<td key={column.id}>
									{!sum ? null : onFoot ? (
										<button
											aria-label={`Below ${column.name}: ${sum.label} ${sum.value}`}
											className="db-sum"
											onClick={(event) =>
												onFoot(column.id, event.currentTarget)
											}
											type="button"
										>
											{text}
										</button>
									) : (
										<div className="db-sum">{text}</div>
									)}
								</td>
							);
						})}
						<td />
					</tr>
				</tfoot>
			)}
		</table>
	);
}

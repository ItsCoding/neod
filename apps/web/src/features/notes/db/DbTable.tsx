// biome-ignore-all lint/a11y/noNoninteractiveElementToInteractiveRole: the ARIA grid pattern on a real table
// The table as an ARIA grid: one tab stop, the arrows move, Enter or F2 edits, Space ticks, Delete empties a cell.
import type { DbEntry } from "@neo/shared";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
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
	typeInfo,
} from "./model";

export type CellRef = { entry: string; column: string };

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
	onToggle,
	onClear,
	addRow,
	count,
	openColumn,
	onColumn,
	onWidth,
	addColumn,
}: {
	name: string;
	columns: readonly ShownColumn[];
	rows: readonly DbEntry[];
	total: number;
	context: CellContext;
	readOnly: boolean;
	onEdit(cell: CellRef): void;
	/** A checkbox. */
	onToggle(cell: CellRef): void;
	onClear(cell: CellRef): void;
	/** The "New entry" line below the last row. */
	addRow: ReactNode;
	count: number;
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
		grid.current
			?.querySelector<HTMLElement>(`[data-cell="${cellKey(ref)}"]`)
			?.focus();
	};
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

	const activate = (ref: CellRef, column: ShownColumn) => {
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
		if (event.altKey) return;
		if (event.key === "ArrowUp" && row === 0 && !readOnly) {
			event.preventDefault();
			focusOn({ entry: HEAD, column: ref.column });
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
		if (!next) return;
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
		activate(ref, column);
	};

	return (
		<table
			aria-label={name}
			aria-readonly={readOnly || undefined}
			aria-rowcount={total + 1}
			className="db-table"
			ref={grid}
			role="grid"
		>
			<thead>
				<tr>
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
				{rows.map((entry, row) => (
					<tr key={entry.id}>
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
									onKeyDown={(event) => onKeyDown(event, row, col, ref, column)}
									role="gridcell"
									tabIndex={tab ? 0 : -1}
								>
									<div className="db-cell" style={{ width: widthOf(column) }}>
										<CellValue
											column={column}
											context={context}
											entry={entry}
										/>
									</div>
								</td>
							);
						})}
						<td aria-hidden="true" className="db-fill" />
					</tr>
				))}
				{addRow ? (
					<tr className="db-add">
						<td colSpan={columns.length + 1}>{addRow}</td>
					</tr>
				) : null}
			</tbody>
			{rows.length === 0 ? null : (
				<tfoot>
					<tr>
						<td>
							<div className="db-sum">
								Count <b>{count.toLocaleString("en-GB")}</b>
							</div>
						</td>
						<td colSpan={columns.length} />
					</tr>
				</tfoot>
			)}
		</table>
	);
}

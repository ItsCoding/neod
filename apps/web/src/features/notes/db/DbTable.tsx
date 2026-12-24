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
import { isEditableType, moveCell, type ShownColumn, typeInfo } from "./model";

export type CellRef = { entry: string; column: string };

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
}) {
	const grid = useRef<HTMLTableElement>(null);
	const [focus, setFocus] = useState<CellRef | null>(null);
	// By id, so that rows another device adds or moves do not shift the focus to another cell.
	const current: CellRef | null =
		focus &&
		rows.some((r) => r.id === focus.entry) &&
		columns.some((c) => c.id === focus.column)
			? focus
			: rows[0] && columns[0]
				? { entry: rows[0].id, column: columns[0].id }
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
		const to = moveCell(
			{ row, col },
			event.key,
			event.ctrlKey || event.metaKey,
			{ rows: rows.length, cols: columns.length },
		);
		if (to) {
			event.preventDefault();
			const next = {
				entry: (rows[to.row] as DbEntry).id,
				column: (columns[to.col] as ShownColumn).id,
			};
			setFocus(next);
			grid.current
				?.querySelector<HTMLElement>(`[data-cell="${cellKey(next)}"]`)
				?.focus();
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
					{columns.map((column) => (
						<th key={column.id} scope="col">
							<div className="db-th" style={{ width: column.width }}>
								<Icon
									name={column.isTitle ? "type" : typeInfo(column.type).icon}
									size="xs"
								/>
								<span className="truncate">{column.name}</span>
							</div>
						</th>
					))}
					{/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: an empty header cell that only takes up room */}
					<th aria-hidden="true" className="db-fill" />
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
									<div className="db-cell" style={{ width: column.width }}>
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

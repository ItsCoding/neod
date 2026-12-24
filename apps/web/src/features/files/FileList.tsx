import type { FileEntry } from "@neo/shared";
import clsx from "clsx";
import {
	type DragEvent,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	useEffect,
	useRef,
} from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { formatBytes, formatDateTime } from "@/lib/format";
import { iconOf } from "./entry-icon";
import { Mark } from "./Mark";
import { formatMode, isFolder, type SortKey } from "./paths";
import type { ClickKeys } from "./selection";

export type EntryAction = "open" | "rename" | "delete";

const SORTS: { key: SortKey; label: string; className: string }[] = [
	{ key: "name", label: "Name", className: "c-name" },
	{ key: "size", label: "Size", className: "c-size" },
	{ key: "mtime", label: "Modified", className: "c-time" },
];

/** A touch that stays this long on a row ticks it (and starts select mode). */
const LONG_PRESS_MS = 500;
/** A finger that moves more than this many pixels is scrolling, not pressing. */
const LONG_PRESS_SLOP = 10;

/** What a row being dragged or dropped on reports to the browser. */
export interface RowDrag {
	/** Called when a row starts to be dragged; returns false to cancel (nothing to move here). */
	onStart: (entry: FileEntry, event: DragEvent) => boolean;
	/** Whether a drop on this row would be accepted (it is a folder and the drag is one of rows; the drop itself decides what happens). */
	canDrop: (entry: FileEntry, event: DragEvent) => boolean;
	onDrop: (entry: FileEntry, event: DragEvent) => void;
	/** The row the drag is over right now (for the highlight). */
	over: string | null;
	setOver: (name: string | null) => void;
}

/**
 * The entries of a folder as a table. Arrow keys move the focus, Space ticks a row (Shift with an arrow ticks a range),
 * Enter opens, F2 renames, Delete deletes; a double click opens too. Ctrl or Command with a click ticks a row, Shift a
 * range; a checkbox on every row does the same for a mouse and a finger, and a long press on a phone starts select mode,
 * where a tap ticks. `menuFor` gives the row's actions menu.
 */
export function FileList({
	entries,
	sort,
	onSort,
	selected,
	onSelect,
	onAction,
	menuFor,
	checked,
	selectMode,
	onCheck,
	onCheckAll,
	readOnly = false,
	drag,
	badgeOf,
	markOf,
}: {
	entries: FileEntry[];
	sort: { key: SortKey; dir: "asc" | "desc" };
	onSort: (key: SortKey) => void;
	selected: string | null;
	onSelect: (name: string) => void;
	onAction: (action: EntryAction, entry: FileEntry) => void;
	menuFor: (entry: FileEntry) => MenuItem[];
	/** The ticked names. */
	checked: ReadonlySet<string>;
	selectMode: boolean;
	onCheck: (name: string, keys: ClickKeys) => void;
	onCheckAll: (on: boolean) => void;
	/** Changes are not allowed here (a session that only watches): rows cannot be dragged. */
	readOnly?: boolean;
	drag?: RowDrag;
	/** A small label after the name (a host page's note about a row, such as "live data"). */
	badgeOf?: (entry: FileEntry) => string | undefined;
	/** The mark of a folder neod fills or an app uses: what it is. */
	markOf?: (entry: FileEntry) => string | undefined;
}) {
	const rows = useRef(new Map<string, HTMLTableRowElement>());
	const focusNext = useRef(false);
	const allBox = useRef<HTMLInputElement>(null);
	const press = useRef<{
		timer: ReturnType<typeof setTimeout>;
		x: number;
		y: number;
	} | null>(null);
	const pressed = useRef(false);

	// A keyboard move focuses the row it selected.
	useEffect(() => {
		if (focusNext.current && selected) {
			focusNext.current = false;
			rows.current.get(selected)?.focus();
		}
	}, [selected]);

	const everything =
		entries.length > 0 && entries.every((e) => checked.has(e.name));
	const some = !everything && entries.some((e) => checked.has(e.name));
	useEffect(() => {
		if (allBox.current) allBox.current.indeterminate = some;
	}, [some]);

	const cancelPress = () => {
		if (press.current) clearTimeout(press.current.timer);
		press.current = null;
	};
	// A press that is still counting when the list goes away must not tick a row that is not there.
	useEffect(
		() => () => {
			if (press.current) clearTimeout(press.current.timer);
		},
		[],
	);

	const onKeyDown = (
		event: KeyboardEvent<HTMLTableRowElement>,
		entry: FileEntry,
		index: number,
	) => {
		if (event.target !== event.currentTarget) return;
		const move = (to: number) => {
			const next = entries[Math.max(0, Math.min(entries.length - 1, to))];
			if (next) {
				focusNext.current = true;
				onSelect(next.name);
				if (event.shiftKey) {
					// Shift with an arrow ticks the rows passed over, starting with this one.
					if (checked.size === 0)
						onCheck(entry.name, { shift: false, toggle: true });
					onCheck(next.name, { shift: true, toggle: false });
				}
			}
			event.preventDefault();
		};
		switch (event.key) {
			case "ArrowDown":
				return move(index + 1);
			case "ArrowUp":
				return move(index - 1);
			case "Home":
				return move(0);
			case "End":
				return move(entries.length - 1);
			case " ":
				event.preventDefault();
				return onCheck(entry.name, { shift: false, toggle: true });
			case "a":
			case "A":
				if (event.ctrlKey || event.metaKey) {
					event.preventDefault();
					return onCheckAll(true);
				}
				return;
			case "Escape":
				if (checked.size > 0) {
					event.preventDefault();
					return onCheckAll(false);
				}
				return;
			case "Enter":
				event.preventDefault();
				return onAction("open", entry);
			case "F2":
				event.preventDefault();
				return onAction("rename", entry);
			case "Delete":
				event.preventDefault();
				return onAction("delete", entry);
		}
	};

	const onRowClick = (event: MouseEvent, entry: FileEntry) => {
		// The click that ends a long press has already ticked the row.
		if (pressed.current) {
			pressed.current = false;
			return;
		}
		onSelect(entry.name);
		const keys = {
			shift: event.shiftKey,
			toggle: event.ctrlKey || event.metaKey,
		};
		if (keys.shift || keys.toggle || selectMode) onCheck(entry.name, keys);
	};

	const onPointerDown = (event: PointerEvent, entry: FileEntry) => {
		if (event.pointerType !== "touch") return;
		cancelPress();
		press.current = {
			x: event.clientX,
			y: event.clientY,
			timer: setTimeout(() => {
				press.current = null;
				pressed.current = true;
				onCheck(entry.name, { shift: false, toggle: true });
			}, LONG_PRESS_MS),
		};
	};
	const onPointerMove = (event: PointerEvent) => {
		const start = press.current;
		if (!start) return;
		if (
			Math.hypot(event.clientX - start.x, event.clientY - start.y) >
			LONG_PRESS_SLOP
		) {
			cancelPress();
		}
	};

	return (
		<table className={clsx("fb-table", selectMode && "is-select-mode")}>
			<thead>
				<tr>
					<th className="c-check">
						<input
							ref={allBox}
							type="checkbox"
							className="fb-check"
							aria-label="Select all"
							checked={everything}
							disabled={entries.length === 0}
							onChange={() => onCheckAll(!everything)}
						/>
					</th>
					{SORTS.map((column) => (
						<th
							key={column.key}
							className={column.className}
							aria-sort={
								sort.key === column.key
									? sort.dir === "asc"
										? "ascending"
										: "descending"
									: "none"
							}
						>
							<button type="button" onClick={() => onSort(column.key)}>
								{column.label}
								{sort.key === column.key ? (
									<Icon
										name={sort.dir === "asc" ? "arrow-up" : "arrow-down"}
										size="xs"
									/>
								) : null}
							</button>
						</th>
					))}
					<th className="c-mode">Mode</th>
					<th className="c-act">
						<span className="sr-only">Actions</span>
					</th>
				</tr>
			</thead>
			<tbody>
				{entries.map((entry, index) => {
					const isChecked = checked.has(entry.name);
					const droppable = drag !== undefined && isFolder(entry);
					return (
						<tr
							key={entry.name}
							ref={(el) => {
								if (el) rows.current.set(entry.name, el);
								else rows.current.delete(entry.name);
							}}
							tabIndex={
								selected === entry.name || (selected === null && index === 0)
									? 0
									: -1
							}
							aria-selected={isChecked || selected === entry.name}
							aria-label={entry.name}
							className={clsx(
								selected === entry.name && "is-selected",
								isChecked && "is-checked",
								droppable && drag?.over === entry.name && "is-drop",
								entry.name.startsWith(".") && "fg-dotfile",
							)}
							draggable={drag !== undefined && !readOnly}
							onDragStart={(event) => {
								if (!drag?.onStart(entry, event)) event.preventDefault();
							}}
							onDragEnd={() => drag?.setOver(null)}
							onDragOver={(event) => {
								if (!droppable || !drag?.canDrop(entry, event)) return;
								event.preventDefault();
								event.stopPropagation();
								drag.setOver(entry.name);
							}}
							onDragLeave={(event) => {
								if (
									drag?.over === entry.name &&
									!event.currentTarget.contains(
										event.relatedTarget as Node | null,
									)
								)
									drag.setOver(null);
							}}
							onDrop={(event) => {
								if (!droppable || !drag?.canDrop(entry, event)) return;
								event.preventDefault();
								event.stopPropagation();
								drag.setOver(null);
								drag.onDrop(entry, event);
							}}
							onClick={(event) => onRowClick(event, entry)}
							onDoubleClick={() => onAction("open", entry)}
							onPointerDown={(event) => onPointerDown(event, entry)}
							onPointerMove={onPointerMove}
							onPointerUp={cancelPress}
							onPointerCancel={cancelPress}
							onContextMenu={(event) => {
								// A long press on a phone opens the context menu in some browsers: that is the tick's gesture here.
								if (pressed.current) event.preventDefault();
							}}
							onKeyDown={(event) => onKeyDown(event, entry, index)}
						>
							<td className="c-check">
								<input
									type="checkbox"
									className="fb-check"
									aria-label={`Select ${entry.name}`}
									checked={isChecked}
									onChange={() => {}}
									onClick={(event) => {
										event.stopPropagation();
										onSelect(entry.name);
										onCheck(entry.name, {
											shift: event.shiftKey,
											toggle: true,
										});
									}}
									onDoubleClick={(event) => event.stopPropagation()}
								/>
							</td>
							<td className="c-name">
								<div className="fb-cell">
									<Icon name={iconOf(entry)} size="sm" />
									<span className="fb-name" title={entry.name}>
										{entry.name}
									</span>
									{markOf?.(entry) ? (
										<Mark name={entry.name} text={markOf(entry) as string} />
									) : null}
									{entry.link ? (
										<span
											className={clsx(
												"fb-link",
												entry.link.kind === "broken" && "is-broken",
											)}
											title={entry.link.target}
										>
											{entry.link.kind === "broken" ? "broken link to " : "→ "}
											{entry.link.target}
										</span>
									) : null}
									{badgeOf?.(entry) ? (
										<Badge kind="outline" sq className="fb-badge">
											{badgeOf(entry)}
										</Badge>
									) : null}
								</div>
							</td>
							<td className="c-size">
								{entry.type === "file" || entry.link?.kind === "file"
									? formatBytes(entry.size)
									: ""}
							</td>
							<td className="c-time">{formatDateTime(entry.mtime)}</td>
							<td className="c-mode mono">{formatMode(entry.mode)}</td>
							<td className="c-act">
								<Kebab
									items={menuFor(entry)}
									label={`Actions for ${entry.name}`}
								/>
							</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}

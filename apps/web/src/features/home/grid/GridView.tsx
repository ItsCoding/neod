import clsx from "clsx";
import { type KeyboardEvent, type RefObject, useState } from "react";
import { Icon } from "@/components/icons";
import { type TileDef, tileDef } from "../tiles/registry";
import { ConfigHost } from "./ConfigHost";
import {
	byReading,
	freeSizes,
	gridSize,
	lineRows,
	nudge,
	type Placement,
	resizeTo,
	rowsOf,
	sameLayout,
	sizeCells,
	sizeWords,
	stepSize,
} from "./engine";
import { GAP, rowTop } from "./metrics";
import { frameStyle, TileFrame } from "./TileFrame";
import { useDrag } from "./useDrag";
import type { GridEditor } from "./useGrid";
import { INCOMING } from "./useTileDrag";

const ARROWS: Record<string, [number, number]> = {
	ArrowLeft: [-1, 0],
	ArrowRight: [1, 0],
	ArrowUp: [0, -1],
	ArrowDown: [0, 1],
};

/**
 * The tiles in their places. Outside edit mode a tile opens its app; in edit mode each has a handle (drag, or the arrow keys),
 * "−" to hide and a corner to resize (on a phone the corner also opens the menu of its sizes). The reflow while dragging is
 * drawn from the engine's answer at every move.
 */
export function GridView({
	editor,
	gridRef,
	dim,
	incoming,
	fresh,
	quiet,
}: {
	editor: GridEditor;
	gridRef: RefObject<HTMLDivElement | null>;
	/** The host does not answer: tiles are dimmed and not clickable. */
	dim: boolean;
	/** The layout with a tile that is being dragged in from the Add tile panel. */
	incoming: Placement[] | null;
	/** The tile that was just added. */
	fresh: string | null;
	/** Whether a tile has nothing to show but one line: alone in its row it is that low. */
	quiet: (p: Placement) => boolean;
}) {
	const { layout, columns, editing } = editor;
	/** The tile that was asked to get wider while it stands at the right edge. */
	const [edgeOf, setEdgeOf] = useState<string | null>(null);
	const { drag, startMove, startResize } = useDrag({
		gridRef,
		columns,
		layout,
		onCommit: editor.commit,
		onSay: editor.say,
		onEdge: setEdgeOf,
		quiet,
	});
	const [configuring, setConfiguring] = useState<string | null>(null);
	/** The tile whose resize corner has the focus. */
	const [cornerOf, setCornerOf] = useState<string | null>(null);
	const shown = drag ? drag.preview : (incoming ?? layout);
	const rows = rowsOf(shown, columns) + (drag || incoming ? 1 : 0);
	const lines = lineRows(shown, columns, quiet);
	// the tile under the pointer is still drawn from where it was taken
	const before = drag ? lineRows(layout, columns, quiet) : lines;
	// the tile being resized: the pointer's, else the one whose corner has the focus
	const free = editing && freeSizes(columns);
	const sizing = !free
		? undefined
		: shown.find(
				(p) => p.id === (drag?.mode === "resize" ? drag.id : cornerOf),
			);
	const sizingDef = sizing && tileDef(sizing.kind);
	const atEdge =
		sizing !== undefined &&
		edgeOf === sizing.id &&
		sizing.x + sizeCells(sizing.size, columns).w >= columns;
	const size =
		sizing && sizingDef
			? sizeWords(sizingDef, columns, sizing.size, atEdge)
			: undefined;

	/** One arrow press on a grid with free sizes: a column wider or narrower, a row taller or shorter. */
	function resizeBy(p: Placement, def: TileDef, dw: number, dh: number) {
		const { w, h } = sizeCells(p.size, columns);
		const blocked = dw > 0 && p.x > 0 && p.x + w >= columns;
		setEdgeOf(blocked ? p.id : null);
		const next = resizeTo(layout, columns, p.id, def, w + dw, h + dh);
		const after = next.find((q) => q.id === p.id) ?? p;
		const said = sizeWords(def, columns, after.size, blocked).text;
		if (sameLayout(next, layout)) editor.say(said);
		else editor.commit(next, said);
	}
	// Reading order outside edit mode (tab order and screen readers follow the page); stable while editing so focus stays put.
	const order: Placement[] = editing
		? layout
		: [...layout].sort((a, b) => a.y - b.y || a.x - b.x);

	function onKey(event: KeyboardEvent<HTMLElement>, p: Placement) {
		const step = ARROWS[event.key];
		const def = tileDef(p.kind);
		if (!step || !def) return;
		event.preventDefault();
		const [dx, dy] = step;
		if (event.shiftKey && freeSizes(columns)) {
			resizeBy(p, def, dx, dy);
			return;
		}
		if (event.shiftKey) {
			const sizes = def.sizes.map((shape) => gridSize(shape, columns));
			const size = stepSize(sizes, columns, p.size, dx, dy);
			if (size) editor.setSize(p.id, size);
			return;
		}
		setEdgeOf(null);
		const next = nudge(layout, columns, p.id, dx, dy);
		const at = next.find((q) => q.id === p.id);
		// A move can leave the tile where it is and change the others (a tile under it went up past it): that is still a move.
		if (at && !sameLayout(next, layout))
			editor.commit(
				next,
				at.x !== p.x || at.y !== p.y
					? `${def.title} moved to column ${at.x + 1}, row ${at.y + 1}`
					: `${def.title} swapped with the tile under it`,
			);
	}

	function onResizeKey(event: KeyboardEvent<HTMLElement>, p: Placement) {
		const step = ARROWS[event.key];
		const def = tileDef(p.kind);
		if (!step || !def) return;
		event.preventDefault();
		resizeBy(p, def, step[0], step[1]);
	}

	/** Where the tile that is being moved, or dragged in, would land. */
	const landing = drag?.mode === "move" ? drag.id : INCOMING;
	const slot =
		drag?.mode === "resize" ? undefined : shown.find((q) => q.id === landing);

	const tileToConfigure = configuring
		? layout.find((p) => p.id === configuring)
		: undefined;

	return (
		<>
			{free ? (
				// the live region below says the same words to a screen reader
				<div
					className={clsx(
						"hm-sizeline",
						(size?.smallest || atEdge) && "is-limit",
					)}
					aria-hidden="true"
				>
					<Icon name="move-diagonal" size="sm" />
					<span>
						{size?.text ??
							"Choose a corner to start: drag it, or press the arrow keys."}
					</span>
				</div>
			) : null}
			<div
				ref={gridRef}
				className={clsx("hm-grid", editing && "is-editing", dim && "is-dim")}
				data-columns={columns}
				data-class={editor.widthClass}
				style={{ height: Math.max(0, rowTop(rows, lines) - GAP) }}
			>
				{sizing ? (
					<div
						className="hm-guides"
						aria-hidden="true"
						style={{
							gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
						}}
					>
						{Array.from({ length: columns }, (_, column) => column).map(
							(column) => (
								<i key={column} />
							),
						)}
					</div>
				) : null}
				{order.map((original) => {
					const def = tileDef(original.kind);
					if (!def) return null;
					const dragging = drag?.id === original.id && drag.mode === "move";
					// the others are drawn where the live reflow puts them, the dragged one under the pointer
					const placement =
						(!dragging && shown.find((q) => q.id === original.id)) || original;
					return (
						<TileFrame
							key={original.id}
							placement={placement}
							def={def}
							columns={columns}
							editing={editing}
							dim={dim}
							dragging={dragging}
							lines={dragging ? before : lines}
							{...(dragging && drag.left !== undefined && drag.top !== undefined
								? { override: { left: drag.left, top: drag.top } }
								: {})}
							onHide={() => {
								// The focused "−" goes away with its tile: focus the grip of the next tile in reading order (the previous one
								// when it was the last), and Add tile when nothing is left.
								const reading = [...layout].sort(byReading);
								const at = reading.findIndex((q) => q.id === original.id);
								const nextId = (reading[at + 1] ?? reading[at - 1])?.id;
								const hadFocus = gridRef.current
									?.querySelector(`[data-id="${original.id}"]`)
									?.contains(document.activeElement);
								editor.hide(original.id);
								if (hadFocus)
									requestAnimationFrame(() => {
										const grip = nextId
											? gridRef.current?.querySelector<HTMLElement>(
													`[data-id="${nextId}"] .hm-grip`,
												)
											: null;
										(
											grip ??
											document.querySelector<HTMLElement>(
												".hm-editbar .hm-ea button",
											)
										)?.focus();
									});
							}}
							onSize={(size) => editor.setSize(original.id, size)}
							{...(def.configure
								? { onConfigure: () => setConfiguring(original.id) }
								: {})}
							onMoveDown={(event) => startMove(event, original.id)}
							onKey={(event) => onKey(event, original)}
							onResizeDown={(event) => startResize(event, original.id)}
							onResizeKey={(event) => onResizeKey(event, original)}
							onSizing={(on) => {
								if (!on) setEdgeOf(null);
								setCornerOf((id) =>
									on ? original.id : id === original.id ? null : id,
								);
							}}
							smallest={sizing?.id === original.id && size?.smallest === true}
							fresh={fresh === original.id}
							onLongPress={editor.enter}
						/>
					);
				})}
				{slot ? (
					<div
						className="hm-ghost"
						aria-hidden="true"
						style={frameStyle(slot, columns, undefined, lines)}
					/>
				) : null}
			</div>
			<div className="sr-only" aria-live="polite" role="status">
				{editor.announcement}
			</div>
			{tileToConfigure ? (
				<ConfigHost
					placement={tileToConfigure}
					onSave={(config) => {
						editor.setConfig(tileToConfigure.id, config);
						setConfiguring(null);
					}}
					onClose={() => setConfiguring(null)}
				/>
			) : null}
		</>
	);
}

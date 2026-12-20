import clsx from "clsx";
import { type KeyboardEvent, type RefObject, useState } from "react";
import { tileDef } from "../tiles/registry";
import { ConfigHost } from "./ConfigHost";
import {
	byReading,
	move,
	type Placement,
	rowsOf,
	sameLayout,
	stepSize,
} from "./engine";
import { GAP, ROW_HEIGHT } from "./metrics";
import { frameStyle, TileFrame } from "./TileFrame";
import { useDrag } from "./useDrag";
import type { GridEditor } from "./useGrid";

const ARROWS: Record<string, [number, number]> = {
	ArrowLeft: [-1, 0],
	ArrowRight: [1, 0],
	ArrowUp: [0, -1],
	ArrowDown: [0, 1],
};

/**
 * The tiles in their places. Outside edit mode a tile opens its app; in edit mode each has a handle (drag, or the arrow keys),
 * a size menu, "−" to hide and a corner to resize. The reflow while dragging is drawn from the engine's answer at every move.
 */
export function GridView({
	editor,
	gridRef,
	dim,
}: {
	editor: GridEditor;
	gridRef: RefObject<HTMLDivElement | null>;
	/** The host does not answer: tiles are dimmed and not clickable. */
	dim: boolean;
}) {
	const { layout, columns, editing } = editor;
	const { drag, startMove, startResize } = useDrag({
		gridRef,
		columns,
		layout,
		onCommit: editor.commit,
	});
	const [configuring, setConfiguring] = useState<string | null>(null);
	const shown = drag ? drag.preview : layout;
	const rows = rowsOf(shown, columns) + (drag ? 1 : 0);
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
		if (event.shiftKey) {
			const size = stepSize(def.sizes, columns, p.size, dx, dy);
			if (size) editor.setSize(p.id, size);
			return;
		}
		const next = move(layout, columns, p.id, { x: p.x + dx, y: p.y + dy });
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

	const tileToConfigure = configuring
		? layout.find((p) => p.id === configuring)
		: undefined;

	return (
		<>
			<div
				ref={gridRef}
				className={clsx("hm-grid", editing && "is-editing", dim && "is-dim")}
				data-columns={columns}
				data-class={editor.widthClass}
				style={{ height: Math.max(0, rows * (ROW_HEIGHT + GAP) - GAP) }}
			>
				{order.map((original) => {
					const def = tileDef(original.kind);
					if (!def) return null;
					const dragging = drag?.id === original.id && drag.mode === "move";
					// the others are drawn where the live reflow puts them, the dragged one under the pointer
					const placement =
						(drag && !dragging && shown.find((q) => q.id === original.id)) ||
						original;
					return (
						<TileFrame
							key={original.id}
							placement={placement}
							def={def}
							columns={columns}
							editing={editing}
							dim={dim}
							dragging={dragging}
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
							onLongPress={editor.enter}
						/>
					);
				})}
				{drag?.mode === "move"
					? (() => {
							const slot = drag.preview.find((q) => q.id === drag.id);
							return slot ? (
								<div
									className="hm-ghost"
									aria-hidden="true"
									style={frameStyle(slot, columns)}
								/>
							) : null;
						})()
					: null}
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

import {
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { tileDef } from "../tiles/registry";
import {
	boxOf,
	cellAt,
	move,
	nearestSize,
	type Placement,
	resize,
	sameLayout,
} from "./engine";
import { columnWidth, GAP, ROW_HEIGHT } from "./metrics";

/** What a drag in progress looks like: the layout the others are drawn in, and where the dragged tile is. */
export type DragState = {
	mode: "move" | "resize";
	id: string;
	/** The layout the other tiles are drawn in (live reflow). */
	preview: Placement[];
	/** Move: the dragged tile's top-left in px, in the grid's coordinates. */
	left?: number;
	top?: number;
};

const EDGE_PX = 56;
const MAX_SCROLL = 16;

/** The nearest ancestor that scrolls vertically (the window's content, the phone's page). */
function scrollParent(el: HTMLElement): HTMLElement | null {
	for (let node = el.parentElement; node; node = node.parentElement) {
		const overflow = getComputedStyle(node).overflowY;
		if (
			(overflow === "auto" || overflow === "scroll") &&
			node.scrollHeight > node.clientHeight
		)
			return node;
	}
	return null;
}

/**
 * Pointer dragging for the grid: `startMove` on a tile's handle moves it (the others make room live and the gaps close), `startResize`
 * on its corner snaps to the sizes it supports. The pointer is captured, so the drag follows outside the tile; the grid scrolls at
 * its edges; Escape cancels. `onCommit` gets the final layout (not called for a cancelled or unchanged drag).
 */
export function useDrag({
	gridRef,
	columns,
	layout,
	onCommit,
}: {
	gridRef: RefObject<HTMLElement | null>;
	columns: number;
	layout: Placement[];
	onCommit: (next: Placement[], say?: string) => void;
}) {
	const [drag, setDrag] = useState<DragState | null>(null);
	/** Stops the drag in progress without committing (Escape, unmount). */
	const cancelRef = useRef<(() => void) | null>(null);

	// stops a drag when the component goes away, and when the window crossed a width class (positions were for the old column count)
	// biome-ignore lint/correctness/useExhaustiveDependencies: `columns` is the trigger, not a value read
	useEffect(() => () => cancelRef.current?.(), [columns]);

	const begin = useCallback(
		(
			event: ReactPointerEvent<HTMLElement>,
			id: string,
			mode: "move" | "resize",
		) => {
			const grid = gridRef.current;
			const tile = layout.find((p) => p.id === id);
			const def = tile && tileDef(tile.kind);
			if (!grid || !tile || !def) return;
			if (event.pointerType === "mouse" && event.button !== 0) return;
			event.preventDefault();
			event.stopPropagation();
			const handle = event.currentTarget;
			handle.setPointerCapture(event.pointerId);

			const startLayout = layout;
			const colW = columnWidth(grid.clientWidth, columns);
			const box = boxOf(tile, columns, colW, ROW_HEIGHT, GAP);
			const first = grid.getBoundingClientRect();
			// where inside the tile the pointer took hold, in grid coordinates
			const grab = {
				x: event.clientX - first.left - box.left,
				y: event.clientY - first.top - box.top,
			};
			const scroller = scrollParent(grid);
			let pointer = { x: event.clientX, y: event.clientY };
			let result: Placement[] = startLayout;
			let frame = 0;
			let ended = false;

			const update = () => {
				const rect = grid.getBoundingClientRect();
				const px = pointer.x - rect.left;
				const py = pointer.y - rect.top;
				if (mode === "move") {
					const left = px - grab.x;
					const top = py - grab.y;
					const cell = cellAt(left, top, colW, ROW_HEIGHT, GAP);
					result = move(startLayout, columns, id, cell);
					setDrag({ mode, id, preview: result, left, top });
				} else {
					const width = px - box.left;
					const height = py - box.top;
					const size = nearestSize(
						def.sizes,
						columns,
						(width + GAP) / (colW + GAP),
						(height + GAP) / (ROW_HEIGHT + GAP),
					);
					result = size
						? (resize(startLayout, columns, id, size, def.sizes) ?? startLayout)
						: startLayout;
					setDrag({ mode, id, preview: result });
				}
			};

			// the grid scrolls while the pointer rests near its top or bottom edge
			const autoScroll = () => {
				if (ended) return;
				if (scroller) {
					const rect = scroller.getBoundingClientRect();
					let step = 0;
					if (pointer.y < rect.top + EDGE_PX)
						step = -Math.min(MAX_SCROLL, (rect.top + EDGE_PX - pointer.y) / 3);
					else if (pointer.y > rect.bottom - EDGE_PX)
						step = Math.min(
							MAX_SCROLL,
							(pointer.y - (rect.bottom - EDGE_PX)) / 3,
						);
					if (step !== 0) {
						scroller.scrollTop += step;
						update();
					}
				}
				frame = requestAnimationFrame(autoScroll);
			};

			const finish = (commit: boolean) => {
				if (ended) return;
				ended = true;
				cancelAnimationFrame(frame);
				handle.removeEventListener("pointermove", onMove);
				handle.removeEventListener("pointerup", onUp);
				handle.removeEventListener("pointercancel", onCancel);
				window.removeEventListener("keydown", onKey, true);
				if (handle.hasPointerCapture(event.pointerId))
					handle.releasePointerCapture(event.pointerId);
				cancelRef.current = null;
				setDrag(null);
				if (commit && !sameLayout(result, startLayout)) {
					const moved = result.find((p) => p.id === id);
					onCommit(
						result,
						moved
							? `${def.title} ${mode === "move" ? "moved" : "resized"}`
							: undefined,
					);
				}
			};
			const onMove = (e: PointerEvent) => {
				pointer = { x: e.clientX, y: e.clientY };
				update();
			};
			const onUp = () => finish(true);
			const onCancel = () => finish(false);
			const onKey = (e: KeyboardEvent) => {
				if (e.key !== "Escape") return;
				e.preventDefault();
				e.stopPropagation();
				finish(false);
			};
			handle.addEventListener("pointermove", onMove);
			handle.addEventListener("pointerup", onUp);
			handle.addEventListener("pointercancel", onCancel);
			window.addEventListener("keydown", onKey, true);
			cancelRef.current = () => finish(false);
			setDrag({ mode, id, preview: startLayout });
			frame = requestAnimationFrame(autoScroll);
		},
		[gridRef, columns, layout, onCommit],
	);

	const startMove = useCallback(
		(event: ReactPointerEvent<HTMLElement>, id: string) =>
			begin(event, id, "move"),
		[begin],
	);
	const startResize = useCallback(
		(event: ReactPointerEvent<HTMLElement>, id: string) =>
			begin(event, id, "resize"),
		[begin],
	);
	return { drag, startMove, startResize, cancel: () => cancelRef.current?.() };
}

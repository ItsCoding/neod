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
	freeSizes,
	gridSize,
	lineRows,
	move,
	nearestSize,
	type Placement,
	resize,
	resizeTo,
	sameLayout,
	sizeCells,
	sizeWords,
} from "./engine";
import { columnWidth, GAP, nearestRow, ROW_HEIGHT, rowTop } from "./metrics";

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

/** Scrolls while the pointer rests near the top or bottom edge; says whether it did. */
export function edgeScroll(scroller: HTMLElement, pointerY: number): boolean {
	const rect = scroller.getBoundingClientRect();
	let step = 0;
	if (pointerY < rect.top + EDGE_PX)
		step = -Math.min(MAX_SCROLL, (rect.top + EDGE_PX - pointerY) / 3);
	else if (pointerY > rect.bottom - EDGE_PX)
		step = Math.min(MAX_SCROLL, (pointerY - (rect.bottom - EDGE_PX)) / 3);
	if (step === 0) return false;
	scroller.scrollTop += step;
	return true;
}

/** The nearest ancestor that would scroll vertically (the window's content, the phone's page): what lies outside it is not seen. */
export function viewOf(el: HTMLElement): HTMLElement | null {
	for (let node = el.parentElement; node; node = node.parentElement) {
		const overflow = getComputedStyle(node).overflowY;
		if (overflow === "auto" || overflow === "scroll") return node;
	}
	return null;
}

/** The nearest ancestor that scrolls vertically now. */
export function scrollParent(el: HTMLElement): HTMLElement | null {
	for (let node = viewOf(el); node; node = viewOf(node))
		if (node.scrollHeight > node.clientHeight) return node;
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
	onSay,
	onEdge,
	quiet,
}: {
	gridRef: RefObject<HTMLElement | null>;
	columns: number;
	layout: Placement[];
	onCommit: (next: Placement[], say?: string) => void;
	/** Something to read out when a drag changed nothing. */
	onSay: (text: string) => void;
	/** The tile that is being dragged wider than the right edge lets it (free sizes), or null. */
	onEdge: (id: string | null) => void;
	/** Which tiles make their row one line high (see `lineRows`). */
	quiet: (p: Placement) => boolean;
}) {
	const [drag, setDrag] = useState<DragState | null>(null);
	/** Stops the drag in progress without committing (Escape, unmount). */
	const cancelRef = useRef<(() => void) | null>(null);
	const isQuiet = useRef(quiet);
	isQuiet.current = quiet;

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
			handle.setPointerCapture?.(event.pointerId);
			// the press was cancelled above, so the handle is focused by hand: the arrows go on from where the drag ended
			if (mode === "resize") handle.focus();

			const startLayout = layout;
			const colW = columnWidth(grid.clientWidth, columns);
			// where the tile is drawn now
			const box = {
				...boxOf(tile, columns, colW, ROW_HEIGHT, GAP),
				top: rowTop(tile.y, lineRows(startLayout, columns, isQuiet.current)),
			};
			// the other tiles: what the rows are is read from them at every move, as they can change during the drag
			const others = startLayout.filter((p) => p.id !== id);
			const wide = sizeCells(tile.size, columns).w;
			const first = grid.getBoundingClientRect();
			// where inside the tile the pointer took hold, in grid coordinates
			const grab = {
				x: event.clientX - first.left - box.left,
				y: event.clientY - first.top - box.top,
			};
			const scroller = scrollParent(grid);
			let pointer = { x: event.clientX, y: event.clientY };
			let result: Placement[] = startLayout;
			/** The pointer asks for more width than there is to the right edge. */
			let blocked = false;
			let frame = 0;
			let ended = false;

			const update = () => {
				const rect = grid.getBoundingClientRect();
				const px = pointer.x - rect.left;
				const py = pointer.y - rect.top;
				if (mode === "move") {
					const left = px - grab.x;
					const top = py - grab.y;
					const x = Math.min(
						cellAt(left, top, colW, ROW_HEIGHT, GAP).x,
						columns - wide,
					);
					const across = { x, w: wide };
					const cell = {
						x,
						y: nearestRow(
							top,
							lineRows(others, columns, isQuiet.current, across),
						),
					};
					result = move(startLayout, columns, id, cell);
					setDrag({ mode, id, preview: result, left, top });
				} else {
					const wide = (px - box.left + GAP) / (colW + GAP);
					const high = (py - box.top + GAP) / (ROW_HEIGHT + GAP);
					if (freeSizes(columns)) {
						blocked = tile.x > 0 && Math.round(wide) > columns - tile.x;
						onEdge(blocked ? id : null);
						result = resizeTo(
							startLayout,
							columns,
							id,
							def,
							Math.round(wide),
							Math.round(high),
						);
					} else {
						const sizes = def.sizes.map((shape) => gridSize(shape, columns));
						const size = nearestSize(sizes, columns, wide, high);
						result = size
							? (resize(startLayout, columns, id, size, sizes) ?? startLayout)
							: startLayout;
					}
					setDrag({ mode, id, preview: result });
				}
			};

			// the grid scrolls while the pointer rests near its top or bottom edge
			const autoScroll = () => {
				if (ended) return;
				if (scroller && edgeScroll(scroller, pointer.y)) update();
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
				if (handle.hasPointerCapture?.(event.pointerId))
					handle.releasePointerCapture(event.pointerId);
				cancelRef.current = null;
				setDrag(null);
				if (!commit) return;
				const moved = result.find((p) => p.id === id);
				const words =
					mode === "resize" && freeSizes(columns) && moved
						? sizeWords(def, columns, moved.size, blocked).text
						: undefined;
				if (!sameLayout(result, startLayout))
					onCommit(
						result,
						words ??
							(moved
								? `${def.title} ${mode === "move" ? "moved" : "resized"}`
								: undefined),
					);
				else if (blocked && words) onSay(words);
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
		[gridRef, columns, layout, onCommit, onSay, onEdge],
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

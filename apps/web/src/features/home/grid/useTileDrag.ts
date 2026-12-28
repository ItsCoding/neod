import {
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { CardDrag } from "./AddTilePanel";
import { gridSize, lineRows, type Placement, place, sizeCells } from "./engine";
import { columnWidth, GAP, ROW_HEIGHT, rowAt } from "./metrics";
import { edgeScroll, scrollParent, viewOf } from "./useDrag";

/** The id of the tile that is only being dragged in: it is not in the layout yet. */
export const INCOMING = "incoming";

/** How far a press moves before it is a drag and no longer a click. */
const START_PX = 6;

export type Incoming = {
	/** The tile's name, shown at the pointer. */
	title: string;
	/** Where the pointer is, in the page. */
	x: number;
	y: number;
	/** The layout with the new tile where it would land, or null while the pointer is not over the grid. */
	preview: Placement[] | null;
};

/**
 * Dragging a card of the Add tile panel into the grid: the tiles make room live, a drop outside the grid or Escape gives it up.
 * A finger is left alone: it scrolls the panel, and a tap adds.
 */
export function useTileDrag({
	gridRef,
	columns,
	layout,
	quiet,
}: {
	gridRef: RefObject<HTMLElement | null>;
	columns: number;
	layout: Placement[];
	/** Which tiles make their row one line high (see `lineRows`). */
	quiet: (p: Placement) => boolean;
}): { incoming: Incoming | null; start: CardDrag } {
	const [incoming, setIncoming] = useState<Incoming | null>(null);
	const cancelRef = useRef<(() => void) | null>(null);
	const latest = useRef(layout);
	latest.current = layout;
	const isQuiet = useRef(quiet);
	isQuiet.current = quiet;

	// stops a drag when the Overview goes away, and when the window crossed a width class
	// biome-ignore lint/correctness/useExhaustiveDependencies: `columns` is the trigger, not a value read
	useEffect(() => () => cancelRef.current?.(), [columns]);

	const start = useCallback<CardDrag>(
		(event, def, on) => {
			if (event.pointerType === "touch") return;
			if (event.pointerType === "mouse" && event.button !== 0) return;
			// a drag must not select the text it passes over
			event.preventDefault();
			event.currentTarget.focus();
			cancelRef.current?.();

			const from = { x: event.clientX, y: event.clientY };
			let pointer = from;
			let moving = false;
			let at: { x: number; y: number } | null = null;
			let frame = 0;
			const size = gridSize(def.defaultSize, columns);

			const update = () => {
				const grid = gridRef.current;
				if (!grid) return;
				const rect = grid.getBoundingClientRect();
				const px = pointer.x - rect.left;
				const py = pointer.y - rect.top;
				// the grid, and the row it grows by, go on where they are out of sight: a drop there is not on it
				const view = viewOf(grid)?.getBoundingClientRect();
				const seen =
					!view || (pointer.y >= view.top && pointer.y <= view.bottom);
				// one row below the last tile still counts: that is how a tile gets to the end
				const over =
					seen &&
					px >= 0 &&
					px <= rect.width &&
					py >= 0 &&
					py <= rect.height + ROW_HEIGHT + GAP;
				const colW = columnWidth(grid.clientWidth, columns);
				const wide = sizeCells(size, columns).w;
				const x = Math.min(columns - wide, Math.floor(px / (colW + GAP)));
				const lines = lineRows(latest.current, columns, isQuiet.current, {
					x,
					w: wide,
				});
				at = over ? { x, y: rowAt(py, lines) } : null;
				setIncoming({
					title: def.title,
					x: pointer.x,
					y: pointer.y,
					preview: at
						? place(
								latest.current,
								columns,
								{ id: INCOMING, kind: def.kind, size },
								at,
							)
						: null,
				});
			};

			const autoScroll = () => {
				const grid = gridRef.current;
				const scroller = grid && scrollParent(grid);
				// only under a pointer over the grid's columns: a low card of the panel stands at the edge itself
				const across = grid?.getBoundingClientRect();
				if (
					scroller &&
					across &&
					pointer.x >= across.left &&
					pointer.x <= across.right &&
					edgeScroll(scroller, pointer.y)
				)
					update();
				frame = requestAnimationFrame(autoScroll);
			};

			const finish = (drop: boolean) => {
				cancelAnimationFrame(frame);
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onCancel);
				window.removeEventListener("keydown", onKey, true);
				cancelRef.current = null;
				setIncoming(null);
				if (drop && moving && at) on.drop(at);
			};
			const onMove = (e: PointerEvent) => {
				pointer = { x: e.clientX, y: e.clientY };
				if (!moving) {
					if (Math.hypot(pointer.x - from.x, pointer.y - from.y) < START_PX)
						return;
					moving = true;
					on.moved();
					frame = requestAnimationFrame(autoScroll);
				}
				update();
			};
			// where it was let go, which need not be where the last move was
			const onUp = (e: PointerEvent) => {
				pointer = { x: e.clientX, y: e.clientY };
				if (moving) update();
				finish(true);
			};
			const onCancel = () => finish(false);
			const onKey = (e: KeyboardEvent) => {
				if (e.key !== "Escape") return;
				// this Escape ends the drag, not the panel
				e.preventDefault();
				e.stopPropagation();
				finish(false);
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
			window.addEventListener("pointercancel", onCancel);
			window.addEventListener("keydown", onKey, true);
			cancelRef.current = () => finish(false);
		},
		[gridRef, columns],
	);

	return { incoming, start };
}

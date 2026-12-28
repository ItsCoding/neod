import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { type Border, bordersOf, moveBorder, type Snapped } from "./borders";
import { useController, useWindowTitles } from "./context";
import { placeRect } from "./layouts";
import { KEY_STEP, KEY_STEP_BIG } from "./limits";
import { leaveEmbeddedPage } from "./pointer";
import { useStoreSelector } from "./store";
import type { DesktopState, Place, WinId } from "./types";
import { writeRect } from "./write-rect";

const snappedOf = (state: DesktopState): Snapped[] =>
	state.order.flatMap((id) => {
		const win = state.windows[id];
		return win?.state === "tiled" && win.tile && win.desk === state.desk
			? [{ id, place: win.tile, min: win.min }]
			: [];
	});

const signature = (state: DesktopState) =>
	JSON.stringify([
		state.area,
		snappedOf(state).map((w) => [w.id, w.place, state.order.indexOf(w.id)]),
	]);

/**
 * The line between snapped neighbours: drag it, or Tab to it and use the arrow keys. While it is dragged the frames are
 * written directly (as a window drag does) and the store learns the places once, on release.
 */
export function Splitters() {
	const controller = useController();
	const titles = useWindowTitles();
	const { store } = controller;
	useStoreSelector(store, signature);
	const state = store.getState();
	const windows = snappedOf(state);
	const borders = bordersOf(windows);
	const [active, setActive] = useState<string | null>(null);
	const pending = useRef<Record<WinId, Place> | null>(null);
	/** Ends the drag that is on, from outside its own events. */
	const abort = useRef<(() => void) | null>(null);
	const { area } = state;
	const total = (border: Border) => (border.axis === "v" ? area.w : area.h);
	const start = (border: Border) => (border.axis === "v" ? area.x : area.y);
	const keyOf = (border: Border) =>
		`${border.axis}:${border.before.join()}|${border.after.join()}`;

	// The line can leave the screen mid-drag (a neighbour closed itself, another desktop is shown): its own events never
	// come then.
	const gone =
		active !== null && !borders.some((border) => keyOf(border) === active);
	useEffect(() => {
		if (gone) abort.current?.();
	}, [gone]);
	useEffect(() => () => abort.current?.(), []);

	function drag(event: PointerEvent<HTMLDivElement>, border: Border) {
		if (event.button !== 0) return;
		event.preventDefault();
		const line = event.currentTarget;
		const layer = line.parentElement;
		const origin = layer?.getBoundingClientRect();
		const { pointerId } = event;
		try {
			line.setPointerCapture(pointerId);
		} catch {
			// A synthetic pointer without an active id (tests).
		}
		controller.assist.set(null);
		setActive(keyOf(border));
		controller.drag.set({ dragging: true, snap: null });
		const frame = (id: WinId) =>
			layer?.querySelector<HTMLElement>(`[data-wm-id="${id}"]`);
		const move = (moved: globalThis.PointerEvent) => {
			if (moved.pointerId !== pointerId) return;
			const at =
				border.axis === "v"
					? moved.clientX - (origin?.left ?? 0)
					: moved.clientY - (origin?.top ?? 0);
			const next = moveBorder(
				border,
				windows,
				at - start(border),
				total(border),
			);
			if (!next) return;
			if (!pending.current) leaveEmbeddedPage();
			pending.current = next.places;
			for (const [id, place] of Object.entries(next.places)) {
				const el = frame(id);
				if (el) writeRect(el, placeRect(place, area));
			}
			line.style[border.axis === "v" ? "left" : "top"] =
				`${start(border) + Math.floor(next.at * total(border))}px`;
		};
		const end = (cancel: boolean) => {
			abort.current = null;
			line.removeEventListener("pointermove", move);
			line.removeEventListener("pointerup", up);
			line.removeEventListener("pointercancel", cancelled);
			document.removeEventListener("keydown", onKey, true);
			controller.drag.set({ dragging: false, snap: null });
			setActive(null);
			const places = pending.current;
			pending.current = null;
			if (cancel || !places) {
				line.style[border.axis === "v" ? "left" : "top"] =
					`${start(border) + Math.floor(border.at * total(border))}px`;
			} else {
				store.dispatch({ type: "places", places });
			}
			// As after a window drag: the frames were written by hand, so each is written to the place the store has now.
			for (const { id } of windows) {
				const el = frame(id);
				const win = store.getState().windows[id];
				if (el && win) writeRect(el, win.bounds);
			}
		};
		const up = (released: globalThis.PointerEvent) => {
			if (released.pointerId === pointerId) end(false);
		};
		const cancelled = () => end(true);
		const onKey = (key: globalThis.KeyboardEvent) => {
			if (key.key !== "Escape") return;
			key.preventDefault();
			key.stopPropagation();
			end(true);
		};
		abort.current = () => end(true);
		line.addEventListener("pointermove", move);
		line.addEventListener("pointerup", up);
		line.addEventListener("pointercancel", cancelled);
		document.addEventListener("keydown", onKey, true);
	}

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>, border: Border) {
		const along: Readonly<Record<string, number>> =
			border.axis === "v"
				? { ArrowLeft: -1, ArrowRight: 1 }
				: { ArrowUp: -1, ArrowDown: 1 };
		const direction = along[event.key];
		if (!direction || event.altKey) return;
		event.preventDefault();
		const step = event.shiftKey ? KEY_STEP_BIG : KEY_STEP;
		const next = moveBorder(
			border,
			windows,
			border.at * total(border) + direction * step,
			total(border),
		);
		if (next) store.dispatch({ type: "places", places: next.places });
	}

	return (
		<>
			{borders.map((border) => {
				const vertical = border.axis === "v";
				const names = [...border.before, ...border.after]
					.flatMap((id) => {
						const win = state.windows[id];
						return win ? [titles.title(win)] : [];
					})
					.join(", ");
				const across = vertical ? area.h : area.w;
				const acrossStart = vertical ? area.y : area.x;
				const line = start(border) + Math.floor(border.at * total(border));
				const offset = acrossStart + border.from * across;
				const length = (border.to - border.from) * across;
				return (
					// biome-ignore lint/a11y/useSemanticElements: an <hr> cannot be focused and dragged as a window splitter
					<div
						// The key stays while the line moves, so the focus stays on it.
						key={keyOf(border)}
						className={`wm-split wm-split-${border.axis}${active === keyOf(border) ? " is-on" : ""}`}
						role="separator"
						tabIndex={0}
						aria-orientation={vertical ? "vertical" : "horizontal"}
						aria-label={`Border between ${names}. Arrow keys move it.`}
						aria-valuenow={Math.round(border.at * 100)}
						aria-valuemin={0}
						aria-valuemax={100}
						style={{
							...(vertical
								? { left: line, top: offset, height: length }
								: { top: line, left: offset, width: length }),
							// Above its own windows, under a window that covers them.
							zIndex: Math.max(
								...[...border.before, ...border.after].map(
									(id) => state.order.indexOf(id) + 1,
								),
							),
						}}
						onPointerDown={(event) => drag(event, border)}
						onKeyDown={(event) => onKeyDown(event, border)}
					/>
				);
			})}
		</>
	);
}

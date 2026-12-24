import { useEffect, useRef } from "react";
import { AppIcon } from "./AppIcon";
import { focusWindow } from "./arrow-focus";
import { useController, useWindowTitles } from "./context";
import { windowsOn } from "./desk-model";
import { isTyping } from "./keyboard";
import { coverage, layoutOf, placeOf, placeRect } from "./layouts";
import type { AppDef } from "./registry";
import { findApp } from "./registry";
import { windowSet } from "./snap-actions";
import { useSignal, useStoreSelector } from "./store";
import type { DesktopState, Win } from "./types";

/**
 * "Which window goes here?" (spec A): after a window was placed, the other windows are offered for the free places of the
 * same layout, one place after the other. Esc or a click elsewhere leaves the rest empty.
 */

const signature = (state: DesktopState) =>
	JSON.stringify([
		state.area,
		Object.values(state.windows).map((w) => [w.id, w.title, w.state, w.tile]),
	]);

/** A key that types: a character (AltGr counts, Ctrl and Cmd chords do not), Enter, Backspace, a composed one. */
const types = (event: KeyboardEvent) =>
	event.isComposing ||
	["Enter", "Backspace", "Dead", "Process"].includes(event.key) ||
	(event.key.length === 1 &&
		!event.metaKey &&
		(!event.ctrlKey || event.altKey));

export function SnapAssist({ apps }: { apps: readonly AppDef[] }) {
	const controller = useController();
	const titles = useWindowTitles();
	const { store } = controller;
	const assist = useSignal(controller.assist);
	useStoreSelector(store, signature);
	const first = useRef<HTMLButtonElement | null>(null);
	const state = store.getState();

	let free: { index: number; name: string }[] = [];
	let candidates: Win[] = [];
	// The offer holds only while the windows are the ones it was made for, and the placed ones are still in place.
	const holds =
		assist !== null &&
		assist.windows === windowSet(state) &&
		assist.placed.every((id) => state.windows[id]?.state === "tiled");
	if (assist && holds) {
		const snapped = windowsOn(state, state.desk).flatMap((w) =>
			w.state === "tiled" && w.tile ? [w.tile] : [],
		);
		free = layoutOf(assist.layout).places.flatMap((place, index) =>
			snapped.some((other) => coverage(place, other) > 0.5)
				? []
				: [{ index, name: place.name }],
		);
		candidates = windowsOn(state, state.desk)
			.filter((win) => !assist.placed.includes(win.id))
			.reverse();
	}
	const open = holds && free.length > 0 && candidates.length > 0;
	const next = free[0]?.index;

	useEffect(() => {
		if (assist && !open) controller.assist.set(null);
	}, [assist, open, controller]);

	useEffect(() => {
		if (open && next !== undefined && assist?.keyboard)
			first.current?.focus({ preventScroll: true });
	}, [open, next, assist?.keyboard]);

	useEffect(() => {
		if (!open) return;
		const outside = (event: PointerEvent) => {
			const target = event.target as Element | null;
			if (!target?.closest(".wm-assist, .wm-picker"))
				controller.assist.set(null);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") {
				// A key of the desktop itself was taken before it came here. Not asked of Escape: a dialog of a window marks
				// that one as taken before anyone has acted on it, and the offer closes first.
				if (event.defaultPrevented) return;
				// Whoever goes on typing where they were is done with the offer; the key goes there.
				if (types(event) && isTyping(event.composedPath()[0] ?? null))
					controller.assist.set(null);
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const inside = document.activeElement?.closest(".wm-assist");
			controller.assist.set(null);
			const focused = store.getState().focused;
			if (inside && focused) focusWindow(focused);
		};
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [open, controller, store]);

	if (!assist || !open) return null;

	const choose = (win: Win, index: number) => {
		const place = placeOf(assist.layout, index);
		if (!place) return;
		store.dispatch({ type: "snap", id: win.id, place });
		controller.announce(`${win.title}: ${free[0]?.name}`);
		controller.assist.set({
			...assist,
			placed: [...assist.placed, win.id],
		});
	};

	return (
		<>
			{free.map(({ index, name }, at) => {
				const place = placeOf(assist.layout, index);
				if (!place) return null;
				const box = placeRect(place, state.area);
				const style = {
					left: box.x + 6,
					top: box.y + 6,
					width: box.w - 12,
					height: box.h - 12,
				};
				if (at > 0)
					return (
						<div key={name} className="wm-assist" style={style}>
							<small>{name}</small>
						</div>
					);
				return (
					<div
						key={name}
						className="wm-assist is-next"
						style={style}
						role="dialog"
						aria-label={`Choose a window for: ${name}`}
						// An offer that left the keyboard where it was: a press on it does not take it from there either.
						onMouseDown={(event) => {
							if (!assist.keyboard) event.preventDefault();
						}}
					>
						<h4>{name}: which window?</h4>
						<div className="wm-assist-list">
							{candidates.map((win, i) => {
								const app = findApp(apps, win.app);
								return (
									<button
										key={win.id}
										ref={i === 0 ? first : undefined}
										type="button"
										className="wm-assist-card"
										onClick={() => choose(win, index)}
									>
										<span className={`dk-t dk-tone-${app?.tone ?? "gray"}`}>
											<AppIcon
												name={app?.icon ?? "layers"}
												url={app?.iconUrl}
											/>
										</span>
										{titles.title(win)}
										{win.state === "minimized" ? (
											<small>in the Dock</small>
										) : null}
									</button>
								);
							})}
						</div>
						<small>Esc or click elsewhere to leave it empty</small>
					</div>
				);
			})}
		</>
	);
}

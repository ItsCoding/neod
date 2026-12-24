import clsx from "clsx";
import {
	type KeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { coverUp } from "@/lib/signed-out";
import { AppIcon } from "./AppIcon";
import { arrowFocus, focusWindow } from "./arrow-focus";
import { useController, useWindowTitles } from "./context";
import { addDesk, moveWindows, removeDesk } from "./desk-actions";
import { deskNumber, windowsOn } from "./desk-model";
import { DRAG_THRESHOLD, MAX_DESKS } from "./limits";
import { type AppDef, findApp } from "./registry";
import { useSignal, useStoreSelector } from "./store";
import type { DeskId, DesktopState, Win, WinId } from "./types";

/**
 * All desktops with their windows in small (spec B): open one, drag a window to another or press its number, add and close
 * desktops. It lies over the windows and the Dock; the menu bar stays.
 */

const signature = (state: DesktopState) =>
	JSON.stringify([
		state.area,
		state.desks,
		state.desk,
		state.order.map((id) => {
			const win = state.windows[id];
			return [id, win?.desk, win?.title, win?.state, win?.bounds];
		}),
	]);

const clamp = (value: number, min: number, max: number) =>
	Math.min(Math.max(value, min), max);

/** Where a window's miniature lies on its desktop's canvas, kept inside it. */
function miniStyle(win: Win, state: DesktopState) {
	const { area } = state;
	const x = clamp((win.bounds.x - area.x) / area.w, 0, 0.8);
	const y = clamp((win.bounds.y - area.y) / area.h, 0, 0.75);
	return {
		left: `${x * 100}%`,
		top: `${y * 100}%`,
		width: `${Math.min(win.bounds.w / area.w, 1 - x) * 100}%`,
		height: `${Math.min(win.bounds.h / area.h, 1 - y) * 100}%`,
		zIndex: state.order.indexOf(win.id) + 1,
	};
}

type Carried = { id: WinId; x: number; y: number; over: DeskId | "new" | null };

/** The card or "New desktop" under the pointer. */
function cardAt(x: number, y: number): DeskId | "new" | null {
	const card = document
		.elementFromPoint?.(x, y)
		?.closest<HTMLElement>("[data-ov-desk]")?.dataset.ovDesk;
	if (card === undefined) return null;
	return card === "new" ? "new" : Number(card);
}

export function DesktopsOverview({
	apps,
	host,
}: {
	apps: readonly AppDef[];
	/** The desktop's root element. */
	host: HTMLElement | null;
}) {
	const controller = useController();
	const open = useSignal(controller.overview);
	if (!open || !host) return null;
	return createPortal(<Overview apps={apps} />, host);
}

function Overview({ apps }: { apps: readonly AppDef[] }) {
	const controller = useController();
	const titles = useWindowTitles();
	const { store } = controller;
	useStoreSelector(store, signature);
	const state = store.getState();
	const root = useRef<HTMLDivElement | null>(null);
	const [carried, setCarried] = useState<Carried | null>(null);
	/** A drag ended on the miniature: the click that follows does not open the window. */
	const dragged = useRef(false);
	/** What to focus after the next render (a closed desktop takes the focused button with it). */
	const refocus = useRef<string | null>(null);
	/** Where the focus goes back to; a window is focused instead when it was chosen. */
	const back = useRef<HTMLElement | null>(
		document.activeElement as HTMLElement | null,
	);
	const leaveTo = useRef<WinId | "desk" | null>(null);
	/** A miniature is in the air: Escape is the drag's, not the overview's. */
	const carrying = useRef(false);

	const find = (key: string) =>
		root.current?.querySelector<HTMLElement>(`[data-k="${key}"]`);
	const current = () =>
		find(`go${store.getState().desk}`)?.focus({ preventScroll: true });

	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when the overview opens; on closing it reads the fresh state
	useEffect(() => {
		// Nothing of the desktop below stays open above it.
		controller.picker.set(null);
		controller.assist.set(null);
		const minis = root.current?.querySelectorAll<HTMLElement>(
			".wm-ov-card.is-cur .wm-ov-mini",
		);
		(minis?.[minis.length - 1] ?? find(`go${state.desk}`))?.focus({
			preventScroll: true,
		});
		return () => {
			const to = leaveTo.current;
			const focused = store.getState().focused;
			// After the desktop behind is reachable again.
			queueMicrotask(() => {
				if (to && to !== "desk") focusWindow(to);
				else if (
					!to &&
					back.current?.isConnected &&
					back.current !== document.body &&
					!back.current.closest("[inert]")
				)
					back.current.focus({ preventScroll: true });
				else if (focused) focusWindow(focused);
			});
		};
	}, []);

	useEffect(() => {
		const key = refocus.current;
		if (!key) return;
		refocus.current = null;
		(find(key) ?? find(`go${store.getState().desk}`))?.focus({
			preventScroll: true,
		});
	});

	const close = () => controller.overview.set(false);
	// Escape goes back wherever the focus is. Heard before the windows behind, which must not act on it.
	useEffect(() => {
		const onEscape = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape" || carrying.current || coverUp()) return;
			// A menu of the menu bar, or a dialog over the overview, closes first.
			const target = event.target as Element | null;
			if (target?.closest?.("[role='menu'], [role='dialog']:not(.wm-ov)"))
				return;
			event.preventDefault();
			event.stopPropagation();
			controller.overview.set(false);
		};
		window.addEventListener("keydown", onEscape, true);
		return () => window.removeEventListener("keydown", onEscape, true);
	}, [controller]);
	const openDesk = (desk: DeskId) => {
		leaveTo.current = "desk";
		store.dispatch({ type: "gotoDesk", desk });
		close();
	};
	const openWindow = (id: WinId) => {
		leaveTo.current = id;
		store.dispatch({ type: "focus", id });
		close();
	};
	const move = (id: WinId, target: DeskId | "new", key?: string) => {
		if (key) refocus.current = key;
		moveWindows(controller, [id], target, { tell: false });
	};
	const closeDesk = (desk: DeskId) => {
		removeDesk(controller, desk);
		refocus.current = `go${store.getState().desk}`;
	};

	function startDrag(event: ReactPointerEvent<HTMLButtonElement>, id: WinId) {
		if (event.button !== 0) return;
		const mini = event.currentTarget;
		const { pointerId } = event;
		const from = { x: event.clientX, y: event.clientY };
		let started = false;
		dragged.current = false;
		try {
			mini.setPointerCapture(pointerId);
		} catch {
			// A synthetic pointer without an active id (tests).
		}
		const move_ = (e: PointerEvent) => {
			if (
				!started &&
				Math.hypot(e.clientX - from.x, e.clientY - from.y) < DRAG_THRESHOLD
			)
				return;
			if (!started) {
				// Carried, as a window: the desktop keys wait.
				controller.drag.set({ dragging: true, snap: null });
			}
			started = true;
			carrying.current = true;
			setCarried({
				id,
				x: e.clientX,
				y: e.clientY,
				over: cardAt(e.clientX, e.clientY),
			});
		};
		const end = (drop: PointerEvent | null) => {
			mini.removeEventListener("pointermove", move_);
			window.removeEventListener("pointerup", up, true);
			window.removeEventListener("pointercancel", cancel, true);
			document.removeEventListener("keydown", onKey, true);
			carrying.current = false;
			setCarried(null);
			if (!started) return;
			controller.drag.set({ dragging: false, snap: null });
			dragged.current = true;
			const target = drop ? cardAt(drop.clientX, drop.clientY) : null;
			// The miniature is made anew in its card: it keeps the keyboard.
			if (target !== null) move(id, target, id);
		};
		const up = (e: PointerEvent) => {
			if (e.pointerId === pointerId) end(e);
		};
		const cancel = (e: PointerEvent) => {
			if (e.pointerId === pointerId) end(null);
		};
		const onKey = (e: globalThis.KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			end(null);
		};
		mini.addEventListener("pointermove", move_);
		// On the window: the drag still ends when the miniature goes away (its window closed).
		window.addEventListener("pointerup", up, true);
		window.addEventListener("pointercancel", cancel, true);
		document.addEventListener("keydown", onKey, true);
	}

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		const at = event.target as HTMLElement;
		const digit = /^[1-8]$/.test(event.key) ? Number(event.key) : 0;
		const win = at.dataset.win;
		const card = at.closest<HTMLElement>(".wm-ov-card");
		if (
			arrowFocus(
				event,
				event.currentTarget,
				".wm-ov-mini, .wm-ov-go, .wm-ov-x, .wm-ov-add, .wm-ov-done",
			)
		) {
			return;
		} else if (digit && win && state.desks[digit - 1] !== undefined) {
			move(win, state.desks[digit - 1] as DeskId, at.dataset.k);
		} else if ((event.key === "Delete" || event.key === "Backspace") && card) {
			closeDesk(Number(card.dataset.ovDesk));
		} else if (event.key === "Tab") {
			// It is modal: Tab goes round inside.
			const items = [
				...event.currentTarget.querySelectorAll<HTMLButtonElement>(
					"button:not(:disabled)",
				),
			];
			const i = items.indexOf(at as HTMLButtonElement);
			items[
				(i + (event.shiftKey ? -1 : 1) + items.length) % items.length
			]?.focus();
		} else return;
		event.preventDefault();
		event.stopPropagation();
	}

	const tile = (win: Win) => {
		const app = findApp(apps, win.app);
		return (
			<span className={`dk-t dk-tone-${app?.tone ?? "gray"}`}>
				<AppIcon name={app?.icon ?? "layers"} url={app?.iconUrl} />
			</span>
		);
	};
	const carriedWin = carried ? state.windows[carried.id] : undefined;

	return (
		<div
			ref={root}
			className="wm-ov"
			role="dialog"
			aria-modal="true"
			aria-label="All desktops"
			onKeyDown={onKeyDown}
			// A click beside the buttons leaves the focus where it is, inside.
			onMouseDown={(event) => {
				if (!(event.target as Element).closest("button"))
					event.preventDefault();
			}}
		>
			<div className="wm-ov-head">
				<h2>All desktops</h2>
				<p>
					Drag a window to another desktop, or press its number. Enter opens.
					Delete closes a desktop. Esc goes back.
				</p>
				<Button size="sm" className="wm-ov-done" onClick={close}>
					Done
				</Button>
			</div>
			<div className="wm-ov-grid">
				{state.desks.map((desk) => {
					const number = deskNumber(state, desk);
					const windows = windowsOn(state, desk);
					return (
						<div
							key={desk}
							className={clsx(
								"wm-ov-card",
								desk === state.desk && "is-cur",
								carried?.over === desk && "is-drop",
							)}
							data-ov-desk={desk}
						>
							<div className="wm-ov-bar">
								<button
									type="button"
									className="wm-ov-go"
									data-k={`go${desk}`}
									aria-current={desk === state.desk}
									onClick={() => openDesk(desk)}
								>
									Desktop {number}
								</button>
								{state.desks.length > 1 ? (
									<button
										type="button"
										className="wm-ov-x"
										data-k={`x${desk}`}
										aria-label={`Close Desktop ${number}; its windows move to the desktop next to it`}
										title="Close desktop (windows are kept)"
										onClick={() => closeDesk(desk)}
									>
										<Icon name="x" />
									</button>
								) : null}
							</div>
							<div
								className="wm-ov-canvas"
								style={{ aspectRatio: `${state.area.w} / ${state.area.h}` }}
							>
								{windows.length === 0 ? (
									<div className="wm-ov-empty">No windows</div>
								) : null}
								{windows.map((win) => (
									<button
										key={win.id}
										type="button"
										className={clsx(
											"wm-ov-mini",
											win.state === "minimized" && "is-min",
										)}
										data-k={win.id}
										data-win={win.id}
										aria-label={`${titles.title(win)}, Desktop ${number}${win.state === "minimized" ? ", in the Dock" : ""}. Enter opens it, a number moves it to that desktop.`}
										style={miniStyle(win, state)}
										onPointerDown={(event) => startDrag(event, win.id)}
										onClick={() => {
											if (dragged.current) dragged.current = false;
											else openWindow(win.id);
										}}
									>
										{tile(win)}
										<span>{titles.title(win)}</span>
									</button>
								))}
							</div>
						</div>
					);
				})}
				<button
					type="button"
					className={clsx("wm-ov-add", carried?.over === "new" && "is-drop")}
					data-k="add"
					data-ov-desk="new"
					disabled={state.desks.length >= MAX_DESKS}
					onClick={() => {
						const made = addDesk(controller);
						if (made !== null) refocus.current = `go${made}`;
						else current();
					}}
				>
					<Icon name="plus" />
					{state.desks.length >= MAX_DESKS
						? `${MAX_DESKS} desktops is the most`
						: "New desktop"}
				</button>
			</div>
			{carried && carriedWin ? (
				<div
					className="wm-ghost"
					style={{ left: carried.x - 75, top: carried.y - 30 }}
					aria-hidden="true"
				>
					{tile(carriedWin)}
					{titles.title(carriedWin)}
				</div>
			) : null}
		</div>
	);
}

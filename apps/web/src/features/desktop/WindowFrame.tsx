import clsx from "clsx";
import {
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	Suspense,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { ConfirmDialog } from "@/components/ui/dialog";
import { LayerContext, useWindowLayer } from "@/components/ui/layer";
import { hasSidebar, navOf } from "@/features/native/app-navs";
import { COMPACT_BELOW } from "@/features/native/layout";
import { appKeyOf } from "@/features/native/nav-model";
import {
	ScreenChromeProvider,
	ScreenTitleBar,
} from "@/features/native/ScreenChrome";
import { sidebarShown } from "@/features/native/sidebar-model";
import { coverUp } from "@/lib/signed-out";
import { type WindowApi, WindowContext } from "@/lib/window";
import { AppIcon } from "./AppIcon";
import { FOCUS_EVENT } from "./arrow-focus";
import { useController, useServiceIcon, useWindowTitles } from "./context";
import { DesktopMenu } from "./DesktopMenu";
import { moveItems } from "./desk-actions";
import { deskOffset } from "./desk-model";
import { toggleFrameFullscreen } from "./fullscreen";
import { GreenButton } from "./GreenButton";
import { type Edge, growRect } from "./geometry";
import { isTyping } from "./keyboard";
import { byKeys } from "./keyboard-home";
import { KEY_STEP, KEY_STEP_BIG } from "./limits";
import { startMove, startResize } from "./pointer";
import { chordLabel } from "./shortcut-labels";
import { halveWindow, openPicker } from "./snap-actions";
import { useSignal, useStoreSelector } from "./store";
import type { WinId } from "./types";
import { WINDOW_BORDER } from "./WindowAppFrame";
import { WindowErrorBoundary } from "./WindowErrorBoundary";

const EDGES: Edge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

function usePageVisible() {
	const [visible, setVisible] = useState(
		() => document.visibilityState !== "hidden",
	);
	useEffect(() => {
		const onChange = () => setVisible(document.visibilityState !== "hidden");
		document.addEventListener("visibilitychange", onChange);
		return () => document.removeEventListener("visibilitychange", onChange);
	}, []);
	return visible;
}

type KeyMode = "move" | "resize" | null;

/**
 * One window: traffic-light controls on the left, title in the middle, a window menu on the right, the page
 * in a scrolling body, and a per-window overlay layer (dialogs, menus and tooltips of the page, spec 9.2).
 * The frame is positioned with left/top/width/height only: no transform, filter or contain, so
 * `position: fixed` descendants and anything Radix places relative to the viewport stay correct.
 */
export function WindowFrame({
	id,
	children,
}: {
	id: WinId;
	children: ReactNode;
}) {
	const controller = useController();
	const serviceIcon = useServiceIcon();
	const titles = useWindowTitles();
	const { store } = controller;
	const win = useStoreSelector(store, (s) => s.windows[id]);
	const focused = useStoreSelector(store, (s) => s.focused === id);
	const z = useStoreSelector(store, (s) => s.order.indexOf(id) + 1);
	// How many desktops the window is from the shown one: 0 is on screen.
	const away = useStoreSelector(store, (s) => {
		const own = s.windows[id];
		return own ? deskOffset(s, own) : 0;
	});
	const pageVisible = usePageVisible();
	const titleId = useId();

	const frameRef = useRef<HTMLElement | null>(null);
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const lastFocus = useRef<HTMLElement | null>(null);
	/** The title bar's button that has, or had, the keyboard for someone who uses the keys. */
	const barFocus = useRef<HTMLElement | null>(null);
	const focusBodyAfterMenu = useRef(false);
	/** "Layouts…" of the window menu: the picker opens once the menu is closed, so the menu cannot take the focus back. */
	const layoutsAfterMenu = useRef(false);
	/** Alt+Space while typing: where the keyboard goes back to when the menu closes. */
	const menuFrom = useRef<HTMLElement | null>(null);
	const layerRef = useRef<HTMLElement | null>(null);
	const guardMessage = useRef<string | null>(null);
	const [closeAsk, setCloseAsk] = useState<{
		message: string;
		resolve: (close: boolean) => void;
	} | null>(null);
	const [reloadKey, setReloadKey] = useState(0);
	const [menuOpen, setMenuOpen] = useState(false);
	const [keyMode, setKeyMode] = useState<KeyMode>(null);

	const minimized = win?.state === "minimized";
	// A window on another desktop stays mounted and pauses what a minimized one pauses.
	const visible = !minimized && away === 0 && pageVisible;

	// The window's overlay layer (M1b): dialogs, menus and tooltips of the page render into it and are modal to
	// this window only. `ready` gates the content, `dialogOpen` makes the body inert.
	const {
		value: layer,
		layerRef: setLayerElement,
		bodyRef: setBodyElement,
		ready,
		dialogOpen,
	} = useWindowLayer(() => store.getState().focused === id);
	// Stable callback refs: the hook's setters, plus a plain ref for focus handling here.
	const attachBody = useCallback(
		(el: HTMLDivElement | null) => {
			bodyRef.current = el;
			setBodyElement(el);
		},
		[setBodyElement],
	);
	const attachLayer = useCallback(
		(el: HTMLDivElement | null) => {
			layerRef.current = el;
			setLayerElement(el);
		},
		[setLayerElement],
	);

	const windowApi = useMemo<WindowApi>(
		() => ({
			id,
			key: win?.key ?? "",
			focused,
			close: () => {
				void controller.requestClose(id);
			},
			setTitle: (title) => store.dispatch({ type: "setTitle", id, title }),
			setBadge: (badge) => store.dispatch({ type: "setBadge", id, badge }),
			setChromeless: (chromeless) =>
				store.dispatch({ type: "setChromeless", id, chromeless }),
			setKeyboardCapture: (capture) => {
				if (capture) controller.capture.set(id);
				else if (controller.capture.get() === id) controller.capture.set(null);
			},
			setCloseGuard: (message) => {
				guardMessage.current = message;
			},
			// The page's question is shown inside this window: bring it forward first (it may be minimized or behind others,
			// as when the Dock closes it), or the close would wait on a dialog nobody can see.
			registerCloseGuard: (guard) =>
				controller.registerCloseGuard(id, () => {
					store.dispatch({ type: "focus", id });
					return guard();
				}),
			holdsHref: (href) => appKeyOf(href, "desktop") === win?.key,
			toggleFullscreen: () => toggleFrameFullscreen(id),
		}),
		[controller, store, id, win?.key, focused],
	);
	const [fullscreen, setFullscreen] = useState(false);
	useEffect(() => {
		const onChange = () =>
			setFullscreen(
				frameRef.current !== null &&
					document.fullscreenElement === frameRef.current,
			);
		document.addEventListener("fullscreenchange", onChange);
		return () => document.removeEventListener("fullscreenchange", onChange);
	}, []);
	const captured = useSignal(controller.capture) === id;
	const windowValue = useMemo(
		() => ({ window: windowApi, visible, fullscreen, captured }),
		[windowApi, visible, fullscreen, captured],
	);

	// "Close anyway?" for a page that set a close guard message (spec 9.1): a dialog in this window's layer.
	useEffect(() => {
		return controller.registerCloseGuard(
			id,
			() =>
				new Promise<boolean>((resolve) => {
					const message = guardMessage.current;
					if (!message) return resolve(true);
					// The question is shown inside the window: bring it back first if it is minimized or behind others.
					store.dispatch({ type: "focus", id });
					setCloseAsk((pending) => {
						// A second close request while the question is open keeps the window.
						if (pending) {
							resolve(false);
							return pending;
						}
						return { message, resolve };
					});
				}),
		);
	}, [controller, id, store]);
	const answerClose = (close: boolean) => {
		setCloseAsk((pending) => {
			pending?.resolve(close);
			return null;
		});
	};

	// Puts the keyboard into the window: the element that had it last. With a dialog open that is inside the dialog (the
	// body is inert); a window that never had it gets its terminal, so it can be typed into at once, else its body.
	const restoreFocus = () => {
		const frame = frameRef.current;
		if (!frame) return;
		const last = (byKeys() && barFocus.current) || lastFocus.current;
		let target: HTMLElement | null | undefined =
			last?.isConnected && frame.contains(last) ? last : null;
		if (dialogOpen && !(target && layerRef.current?.contains(target))) {
			const dialog =
				layerRef.current?.querySelector<HTMLElement>("[role='dialog']");
			target =
				dialog?.querySelector<HTMLElement>(
					"input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])",
				) ?? dialog;
		}
		target ??= frame.querySelector<HTMLElement>(".xterm-helper-textarea");
		target?.focus({ preventScroll: true });
		// A terminal behind its chat view takes no focus.
		if (!frame.contains(document.activeElement))
			bodyRef.current?.focus({ preventScroll: true });
	};
	const restoreFocusRef = useRef(restoreFocus);
	restoreFocusRef.current = restoreFocus;
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs on focus changes only; a dialog that opens in the focused window takes focus itself
	useEffect(() => {
		const frame = frameRef.current;
		if (!focused || !frame || frame.contains(document.activeElement)) return;
		// Switched by keyboard with the desktop numbers in the Dock: the keyboard stays there.
		if (document.activeElement?.closest("[data-desk-switch]")) return;
		restoreFocus();
	}, [focused]);
	// Whatever closes on top of the desktop (the overview, the offer) hands the keyboard back with this event.
	useEffect(() => {
		const frame = frameRef.current;
		const restore = () => restoreFocusRef.current();
		frame?.addEventListener(FOCUS_EVENT, restore);
		return () => frame?.removeEventListener(FOCUS_EVENT, restore);
	}, []);

	const raise = () => {
		const state = store.getState();
		// A window out of sight never pulls the view to its desktop by itself.
		if (state.windows[id]?.desk !== state.desk) return;
		if (state.focused !== id) store.dispatch({ type: "focus", id });
	};

	// Move and Resize, and the window menu, end when the window leaves the screen: no key may act on it from elsewhere.
	useEffect(() => {
		if (away === 0) return;
		setKeyMode(null);
		setMenuOpen(false);
	}, [away]);

	const startKeyMode = (mode: Exclude<KeyMode, null>) => {
		focusBodyAfterMenu.current = true;
		setKeyMode(mode);
		controller.announce(
			mode === "move"
				? "Move mode. Use the arrow keys, Enter or Escape to finish."
				: "Resize mode. Use the arrow keys, Enter or Escape to finish.",
		);
	};

	// While Move or Resize is on, the arrow keys, Enter and Escape belong to it wherever the focus is: the menu
	// that started it is still closing, and focus may not be inside the window yet.
	useEffect(() => {
		if (!keyMode) return;
		const onKey = (event: globalThis.KeyboardEvent) => {
			// Keys typed into the sign-in over the desktop are its own (Enter submits it, the arrows move its caret).
			if (coverUp()) return;
			const state = store.getState();
			const current = state.windows[id];
			if (!current) return;
			const step = event.shiftKey ? KEY_STEP_BIG : KEY_STEP;
			const dx =
				event.key === "ArrowRight"
					? step
					: event.key === "ArrowLeft"
						? -step
						: 0;
			const dy =
				event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0;
			if (dx || dy) {
				event.preventDefault();
				event.stopPropagation();
				const bounds =
					keyMode === "move"
						? {
								...current.bounds,
								x: current.bounds.x + dx,
								y: current.bounds.y + dy,
							}
						: growRect(current.bounds, dx, dy, current.min, state.area);
				store.dispatch({ type: "moveTo", id, bounds });
			} else if (event.key === "Enter" || event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setKeyMode(null);
				controller.announce(
					keyMode === "move" ? "Move finished" : "Resize finished",
				);
			}
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [keyMode, store, controller, id]);

	const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		// Alt+Space opens the window menu where the browser allows it.
		if (event.altKey && event.code === "Space") {
			event.preventDefault();
			const target = event.target as HTMLElement;
			menuFrom.current = isTyping(target) ? target : null;
			setMenuOpen(true);
		}
	};

	if (!win) return null;

	// The app's sidebar (native apps only): the toggle needs a frame wide enough to draw it; open by choice, else by width.
	const frameWidth = win.bounds.w - WINDOW_BORDER;
	const sidebarApp = hasSidebar(navOf(win.app)) && frameWidth >= COMPACT_BELOW;
	const sidebarOpen = sidebarShown({
		hasSidebar: sidebarApp,
		pref: win.sidebar,
		frameWidth,
	});
	const maximized = win.state === "maximized";
	const zoomLabel = maximized ? "Restore" : "Maximize";
	const bounds = win.bounds;

	/** Events of the title bar's own elements only: menus are portalled, but React still bubbles their events here. */
	const fromBar = (event: { currentTarget: Element; target: EventTarget }) =>
		event.currentTarget.contains(event.target as Node);

	const onBarPointerDown = (event: PointerEvent<HTMLElement>) => {
		if (
			!fromBar(event) ||
			(event.target as HTMLElement).closest("button, a, input, [data-no-drag]")
		) {
			return;
		}
		startMove(event, controller, id, frameRef.current);
	};

	return (
		<WindowContext.Provider value={windowValue}>
			<ScreenChromeProvider>
				<LayerContext.Provider value={layer}>
					<section
						ref={frameRef}
						className={clsx(
							"wm-win",
							focused && "is-focus",
							maximized && "is-max",
							win.state === "tiled" && "is-tiled",
							win.chromeless && "is-chromeless",
							away !== 0 && "is-away",
						)}
						data-wm-id={id}
						data-app={win.app}
						data-state={win.state}
						aria-labelledby={titleId}
						hidden={minimized}
						// Not reachable by keyboard or screen reader while another desktop is shown.
						inert={away !== 0}
						style={{
							left: bounds.x,
							top: bounds.y,
							width: bounds.w,
							height: bounds.h,
							zIndex: z,
							// Only a window that is away is translated: a translated frame would hold the fixed dialogs of its page.
							translate: away ? `calc(${away} * (100vw + 24px)) 0` : undefined,
						}}
						onPointerDownCapture={raise}
						onFocusCapture={(event) => {
							raise();
							const target = event.target as HTMLElement;
							// Menus and the layouts are portalled (React still brings their focus here).
							if (!event.currentTarget.contains(target)) return;
							// Nobody types on a button of the title bar: it does not replace where they did. Reached by keys it is
							// still the place of someone who goes on with the keys.
							const button = target.closest(".wm-bar") && !isTyping(target);
							barFocus.current = button && byKeys() ? target : null;
							if (!button)
								lastFocus.current = target === bodyRef.current ? null : target;
						}}
						onKeyDown={onKeyDown}
					>
						<div
							className="wm-bar"
							role="toolbar"
							aria-label={`${titles.title(win)} window controls`}
							onPointerDown={onBarPointerDown}
							onDoubleClick={(event) => {
								if (!fromBar(event)) return;
								if ((event.target as HTMLElement).closest("button")) return;
								store.dispatch({ type: "toggleMaximize", id });
							}}
						>
							<div
								className="wm-lead"
								data-side={sidebarOpen ? "open" : "closed"}
							>
								<div className="wm-lights">
									<button
										type="button"
										className="wm-tl wm-tl-r"
										aria-label="Close"
										onClick={() => void controller.requestClose(id)}
									>
										<Icon name="x" />
									</button>
									<button
										type="button"
										className="wm-tl wm-tl-y"
										aria-label="Minimize"
										onClick={() => store.dispatch({ type: "minimize", id })}
									>
										<Icon name="minus" />
									</button>
									<GreenButton id={id} maximized={maximized} />
								</div>
								{sidebarApp ? (
									<button
										type="button"
										className="wm-btn wm-side-tg"
										aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
										aria-expanded={sidebarOpen}
										aria-controls={`nx-side-${id}`}
										onClick={() =>
											store.dispatch({
												type: "setSidebar",
												id,
												open: !sidebarOpen,
											})
										}
									>
										<Icon name="panel-left" />
									</button>
								) : null}
							</div>
							<ScreenTitleBar
								titleId={titleId}
								appTitle={titles.appTitle(win)}
								// Only Settings keeps its app's name as the screen title and heads the page itself; every other app's
								// screen title is exact (Files says just "Files" until a remote session is confirmed).
								windowTitle={
									win.app === "settings" ? titles.title(win) : undefined
								}
								fallback={
									<>
										<AppIcon name="globe" url={serviceIcon(win.svc)} bare />
										{titles.title(win)}
									</>
								}
							/>
							<div className="wm-actions">
								{win.chromeless ? (
									<button
										type="button"
										className="wm-chip"
										onClick={() =>
											store.dispatch({
												type: "setChromeless",
												id,
												chromeless: false,
											})
										}
									>
										Exit fill
									</button>
								) : null}
								<DesktopMenu
									open={menuOpen}
									onOpenChange={setMenuOpen}
									align="end"
									label="Window menu"
									onCloseAutoFocus={(event) => {
										const from = menuFrom.current;
										menuFrom.current = null;
										// (Move and Resize take the keyboard into the window instead.)
										if (from?.isConnected && !focusBodyAfterMenu.current) {
											event.preventDefault();
											from.focus({ preventScroll: true });
										}
										if (layoutsAfterMenu.current) {
											layoutsAfterMenu.current = false;
											event.preventDefault();
											openPicker(controller, id);
											return;
										}
										// Move and Resize take the keyboard: focus goes into the window, not back to the menu button.
										if (!focusBodyAfterMenu.current) return;
										focusBodyAfterMenu.current = false;
										event.preventDefault();
										bodyRef.current?.focus({ preventScroll: true });
									}}
									trigger={
										<button
											type="button"
											className="wm-btn"
											aria-label="Window menu"
										>
											<Icon name="more-horizontal" />
										</button>
									}
									items={[
										{
											label: "Move",
											icon: "arrows-up-down",
											onSelect: () => startKeyMode("move"),
										},
										{
											label: "Resize",
											icon: "maximize",
											onSelect: () => startKeyMode("resize"),
										},
										{ divider: true },
										{
											label: "Layouts…",
											icon: "grid",
											kbd: chordLabel("S"),
											onSelect: () => {
												layoutsAfterMenu.current = true;
											},
										},
										{
											label: "Left half",
											kbd: chordLabel("←"),
											onSelect: () => halveWindow(controller, id, "left"),
										},
										{
											label: "Right half",
											kbd: chordLabel("→"),
											onSelect: () => halveWindow(controller, id, "right"),
										},
										{
											label: zoomLabel,
											icon: maximized ? "minimize" : "maximize",
											kbd: chordLabel("↑"),
											onSelect: () =>
												store.dispatch({ type: "toggleMaximize", id }),
										},
										{
											label: "Minimize",
											icon: "minus",
											kbd: chordLabel("M"),
											onSelect: () => store.dispatch({ type: "minimize", id }),
										},
										{ divider: true },
										...(menuOpen ? moveItems(controller, [id]) : []),
										{ divider: true },
										{
											label: "Close",
											icon: "x",
											kbd: chordLabel("W"),
											onSelect: () => void controller.requestClose(id),
										},
									]}
								/>
							</div>
						</div>
						<div className="wm-reveal" aria-hidden="true" />
						<div
							ref={attachBody}
							className="layer-body wm-body view is-static"
							tabIndex={-1}
							inert={dialogOpen}
						>
							{win.mountedOnce && ready ? (
								<WindowErrorBoundary
									key={reloadKey}
									onReload={() => setReloadKey((n) => n + 1)}
									onClose={() => void controller.requestClose(id)}
								>
									<Suspense
										fallback={<div className="wm-skeleton" aria-busy="true" />}
									>
										{children}
									</Suspense>
								</WindowErrorBoundary>
							) : null}
						</div>
						<div
							ref={attachLayer}
							className="layer-root wm-layer"
							data-wm-layer
						/>
						<ConfirmDialog
							open={closeAsk !== null}
							onOpenChange={(open) => {
								if (!open) answerClose(false);
							}}
							title="Close this window?"
							message={closeAsk?.message}
							confirmLabel="Close anyway"
							cancelLabel="Keep open"
							danger
							onConfirm={() => answerClose(true)}
						/>
						{maximized
							? null
							: EDGES.map((edge) => (
									<div
										key={edge}
										className={`wm-rz wm-rz-${edge}`}
										data-edge={edge}
										onPointerDown={(event) =>
											startResize(event, controller, id, frameRef.current, edge)
										}
									/>
								))}
					</section>
				</LayerContext.Provider>
			</ScreenChromeProvider>
		</WindowContext.Provider>
	);
}

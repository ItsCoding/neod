import clsx from "clsx";
import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	useRef,
	useState,
	type WheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import type { MenuItem } from "@/components/ui/menu";
import { navOf } from "@/features/native/app-navs";
import { AppIcon } from "./AppIcon";
import {
	type ServiceIconOf,
	useController,
	useOpenHref,
	useWindowTitles,
} from "./context";
import { DeskSwitch } from "./DeskSwitch";
import { DesktopMenu } from "./DesktopMenu";
import { goToDesk, moveItems, moveWindows } from "./desk-actions";
import { createDeskHold, dockHit } from "./desk-drop";
import { deskNumber } from "./desk-model";
import {
	buildDockModel,
	type DockApp,
	dockClickAction,
	magnifiedSize,
	openApp,
} from "./dock-model";
import { DRAG_THRESHOLD } from "./limits";
import { leaveEmbeddedPage } from "./pointer";
import { type AppDef, refOfApp } from "./registry";
import { useChromeState, useSignal } from "./store";

/**
 * The Dock (spec 9.3): pinned apps, running apps that are not pinned, a separator, minimized windows, and the
 * launcher button. A `role="toolbar"` of buttons with a roving tab stop; arrow keys move between items.
 */

const TILE = (app: AppDef) => `dk-t dk-tone-${app.tone}`;

/** A tooltip in a part that scrolls lies over the Dock: it is placed from where its icon is now. */
function placeTip(target: EventTarget) {
	const item = (target as Element).closest<HTMLElement>(".dk");
	const dock = item?.closest(".wm-dock")?.getBoundingClientRect();
	if (!item || !dock) return;
	const at = item.getBoundingClientRect();
	item.style.setProperty("--x", `${at.left + at.width / 2 - dock.left}px`);
	item.style.setProperty("--y", `${at.top + at.height / 2 - dock.top}px`);
}

export function Dock({
	apps,
	badges,
	serviceIcon,
	onLauncher,
	onDrawer,
	onAddApp,
}: {
	apps: readonly AppDef[];
	/** The apps' own counts (the Assistant's chats that need the owner), by app id. */
	badges?: Readonly<Record<string, number>>;
	/** The own icon of a web app's route: its running entry shows it (the launcher's icon). */
	serviceIcon?: ServiceIconOf;
	onLauncher: () => void;
	/** Opens the App Drawer (the Dock's Drawer button); without it there is no button. */
	onDrawer?: () => void;
	/** "Add app…" in the Dock menu. */
	onAddApp?: () => void;
}) {
	const controller = useController();
	const open = useOpenHref();
	const titles = useWindowTitles();
	const { store, pins } = controller;
	const state = useChromeState(store);
	const pinned = useSignal(pins);
	const model = buildDockModel(state, apps, pinned, badges, serviceIcon);
	const prefs = useSignal(controller.prefs);
	const [menuFor, setMenuFor] = useState<string | null>(null);
	const [tab, setTab] = useState(0);
	const { moving } = useSignal(controller.drag);
	const [ghost, setGhost] = useState<{
		entry: DockApp;
		x: number;
		y: number;
	} | null>(null);
	/** A drag of an icon just ended: the click that follows does nothing. */
	const dragged = useRef(false);
	const barRef = useRef<HTMLDivElement | null>(null);
	const centers = useRef<{ el: HTMLElement; x: number; y: number }[]>([]);

	const vertical = prefs.dock.position !== "bottom";
	const magnification =
		prefs.dock.magnification.enabled && prefs.animations === "full";
	const base = prefs.dock.size;

	function activate(entry: DockApp) {
		// The click that ends a drag of the icon is not a click.
		if (dragged.current) {
			dragged.current = false;
			return;
		}
		const action = dockClickAction(store.getState(), entry);
		if (action.type === "open") openApp(controller, entry.app);
		else if (action.type === "minimize") store.dispatch(action);
		else store.dispatch({ type: "focus", id: action.id });
	}

	function togglePin(entry: DockApp) {
		const ref = refOfApp(entry.app);
		const current = pins.get();
		controller.setPins(
			entry.pinned
				? current.filter((pin) => pin !== ref && pin !== entry.app.id)
				: [...current, ref],
		);
	}

	function menuItems(entry: DockApp): MenuItem[] {
		const items: MenuItem[] = [{ heading: entry.app.title }];
		for (const win of entry.windows) {
			items.push({
				label: titles.title(win),
				right:
					win.desk !== state.desk
						? `Desktop ${deskNumber(state, win.desk)}`
						: win.state === "minimized"
							? "minimized"
							: undefined,
				checked: state.focused === win.id,
				onSelect: () => store.dispatch({ type: "focus", id: win.id }),
			});
		}
		if (entry.windows.length > 0) items.push({ divider: true });
		if (
			!entry.app.hidden &&
			(!entry.app.single ||
				entry.windows.length === 0 ||
				navOf(entry.app.id)?.severalWindows)
		) {
			items.push({
				label: entry.windows.length === 0 ? "Open" : "New window",
				icon: "plus",
				onSelect: () => openApp(controller, entry.app, { forceNew: true }),
			});
		}
		for (const action of entry.app.actions ?? []) {
			items.push({
				label: action.label,
				icon: action.icon ?? "plus",
				onSelect: () => void open(action.href),
			});
		}
		if (!entry.app.hidden)
			items.push({
				label: entry.pinned ? "Remove from Dock" : "Keep in Dock",
				icon: "link",
				onSelect: () => togglePin(entry),
			});
		if (entry.windows.length > 0) {
			items.push({
				label: "Quit",
				icon: "x",
				onSelect: () => {
					// One window at a time, in order: a window's question (VS Code, "Close anyway?") is answered before the
					// next one is asked, and Cancel keeps the rest.
					const windows = [...entry.windows];
					void (async () => {
						for (const win of windows)
							if (!(await controller.requestClose(win.id))) return;
					})();
				},
			});
		}
		// All of the app's windows on this desktop, as dragging its icon onto a number does.
		if (menuFor === entry.app.id && entry.here.length > 0) {
			items.push({ divider: true });
			items.push(
				...moveItems(
					controller,
					entry.here.map((win) => win.id),
					{
						name: entry.here.length === 1 ? undefined : entry.app.title,
					},
				),
			);
		}
		items.push({ divider: true });
		if (onAddApp)
			items.push({ label: "Add app…", icon: "plus", onSelect: onAddApp });
		items.push({
			label: "Magnification",
			checked: prefs.dock.magnification.enabled,
			onSelect: () =>
				controller.setPrefs({
					...prefs,
					dock: {
						...prefs.dock,
						magnification: {
							...prefs.dock.magnification,
							enabled: !prefs.dock.magnification.enabled,
						},
					},
				}),
		});
		return items;
	}

	/**
	 * Dragging an app's icon onto a desktop's number takes all its windows of this desktop there. Inside the Dock dragging
	 * means nothing. Holding over a number switches there; letting go on that desktop then puts them down.
	 */
	function startIconDrag(
		event: PointerEvent<HTMLButtonElement>,
		entry: DockApp,
	) {
		dragged.current = false;
		if (event.button !== 0 || entry.here.length === 0) return;
		if (store.getState().desks.length < 2) return;
		const button = event.currentTarget;
		const { pointerId } = event;
		const from = { x: event.clientX, y: event.clientY };
		const source = store.getState().desk;
		const ids = entry.here.map((win) => win.id);
		const name = ids.length === 1 ? undefined : entry.app.title;
		let started = false;
		const hold = createDeskHold((desk) => goToDesk(controller, desk));
		try {
			button.setPointerCapture(pointerId);
		} catch {
			// A synthetic pointer without an active id (tests).
		}
		const move = (e: globalThis.PointerEvent) => {
			if (
				!started &&
				Math.hypot(e.clientX - from.x, e.clientY - from.y) < DRAG_THRESHOLD
			)
				return;
			if (!started) leaveEmbeddedPage();
			started = true;
			dragged.current = true;
			const { desk } = dockHit(e.clientX, e.clientY);
			hold.over(desk === store.getState().desk ? null : desk);
			controller.drag.set({
				dragging: true,
				snap: null,
				moving: true,
				over: desk,
			});
			setGhost({ entry, x: e.clientX, y: e.clientY });
		};
		const end = (drop: globalThis.PointerEvent | null) => {
			button.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up, true);
			window.removeEventListener("pointercancel", cancel, true);
			document.removeEventListener("keydown", onEscape, true);
			hold.stop();
			if (!started) return;
			controller.drag.set({ dragging: false, snap: null });
			setGhost(null);
			if (!drop) return;
			const { desk, dock } = dockHit(drop.clientX, drop.clientY);
			const shown = store.getState().desk;
			if (desk !== null) {
				moveWindows(controller, ids, desk, { name, tell: desk !== shown });
			} else if (!dock && shown !== source) {
				moveWindows(controller, ids, shown, { name, tell: false });
			}
		};
		const up = (e: globalThis.PointerEvent) => {
			if (e.pointerId === pointerId) end(e);
		};
		const cancel = (e: globalThis.PointerEvent) => {
			if (e.pointerId === pointerId) end(null);
		};
		const onEscape = (e: globalThis.KeyboardEvent) => {
			if (e.key !== "Escape" || !started) return;
			e.preventDefault();
			e.stopPropagation();
			end(null);
		};
		button.addEventListener("pointermove", move);
		// On the window: the drag still ends when the icon goes away (its last window closed).
		window.addEventListener("pointerup", up, true);
		window.addEventListener("pointercancel", cancel, true);
		document.addEventListener("keydown", onEscape, true);
	}

	function onPointerEnter() {
		const bar = barRef.current;
		if (!bar || !magnification) return;
		centers.current = [
			...bar.querySelectorAll<HTMLElement>(
				"[data-dock-item]:not([data-desk-switch])",
			),
		].map((el) => {
			const rect = el.getBoundingClientRect();
			return {
				el,
				x: rect.left + rect.width / 2,
				y: rect.top + rect.height / 2,
			};
		});
	}
	function onPointerMove(event: PointerEvent<HTMLDivElement>) {
		const bar = barRef.current;
		if (!bar || !magnification || event.pointerType === "touch") return;
		if (centers.current.length === 0) onPointerEnter();
		for (const item of centers.current) {
			const distance = Math.abs(
				vertical ? event.clientY - item.y : event.clientX - item.x,
			);
			item.el.style.setProperty(
				"--dk",
				`${magnifiedSize(distance, base, prefs.dock.magnification.size)}px`,
			);
		}
	}
	function onPointerLeave() {
		for (const item of centers.current) item.el.style.removeProperty("--dk");
		centers.current = [];
	}

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		const next = vertical ? "ArrowDown" : "ArrowRight";
		const prev = vertical ? "ArrowUp" : "ArrowLeft";
		const items = [
			...(barRef.current?.querySelectorAll<HTMLElement>("[data-dock-item]") ??
				[]),
		];
		const at = items.indexOf(document.activeElement as HTMLElement);
		if (at < 0) return;
		let target = -1;
		if (event.key === next) target = (at + 1) % items.length;
		else if (event.key === prev)
			target = (at - 1 + items.length) % items.length;
		else if (event.key === "Home") target = 0;
		else if (event.key === "End") target = items.length - 1;
		if (target < 0) return;
		event.preventDefault();
		items[target]?.focus();
		setTab(target);
	}

	let index = -1;
	const nextIndex = () => {
		index += 1;
		return index;
	};
	// Entries are numbered in render order for the roving tab stop; compute the launcher's number up front.
	const launcherIndex = model.apps.length + model.minimized.length;
	const searchIndex = onDrawer ? launcherIndex + 1 : launcherIndex;
	const switches = state.desks.length > 1 ? state.desks.length + 1 : 1;
	const activeTab = Math.min(tab, searchIndex + switches);
	// The icons and the desktops' little screens give way together, down to 28 px (desktop.css). The sizes are worked
	// out from how many there are and the room that is not theirs: padding, gaps, lines and the grid button.
	const icons = model.apps.length + (onDrawer ? 2 : 1);
	const mins = model.minimized.length;
	const desks = switches - 1;
	const seps = mins > 0 ? 3 : 2;
	const style = {
		"--dk": `${base}px`,
		"--units": icons + mins * 0.85 + desks * (vertical ? 0.65 : 0.88),
		"--fixed": `${20 + 6 * (icons + mins + seps) + 7 * seps + (vertical ? 34 : 30) + 5 * desks}px`,
	} as CSSProperties;

	/** A mouse wheel turns up and down only: in a bottom Dock that moves the row. */
	const onWheel = (event: WheelEvent<HTMLDivElement>) => {
		if (!vertical && !event.deltaX)
			event.currentTarget.scrollLeft += event.deltaY;
		// The icons moved under the pointer.
		onPointerLeave();
	};
	const tips = {
		onPointerOver: (event: { target: EventTarget }) => placeTip(event.target),
		onFocus: (event: { target: EventTarget }) => placeTip(event.target),
	};

	return (
		<div
			ref={barRef}
			id="wm-dock"
			className={clsx(
				"wm-dock",
				`wm-dock-${prefs.dock.position}`,
				magnification && "has-mag",
			)}
			role="toolbar"
			aria-label="Dock"
			aria-orientation={vertical ? "vertical" : "horizontal"}
			data-autohide={prefs.dock.autoHide ? "true" : undefined}
			data-menu={menuFor ? "open" : undefined}
			// Always shown while something is carried, also when it hides itself.
			data-drag={moving ? "true" : undefined}
			style={style}
			onKeyDown={onKeyDown}
			onPointerEnter={onPointerEnter}
			onPointerMove={onPointerMove}
			onPointerLeave={onPointerLeave}
		>
			{/* The two parts that scroll when their icons at their smallest do not fit: minimised windows first. */}
			<div className="dk-scroll dk-apps" onWheel={onWheel} {...tips}>
				{model.apps.map((entry) => {
					const i = nextIndex();
					const running = entry.here.length > 0;
					const away =
						entry.away === null ? undefined : `Desktop ${entry.away}`;
					return (
						<div key={entry.app.id} className="dk-slot">
							<button
								type="button"
								data-dock-item
								data-app={entry.app.id}
								className={clsx("dk", running && "run")}
								aria-label={
									away ? `${entry.app.title}, on ${away}` : entry.app.title
								}
								aria-pressed={entry.focused}
								tabIndex={activeTab === i ? 0 : -1}
								onFocus={() => setTab(i)}
								onClick={() => activate(entry)}
								onPointerDown={(event) => startIconDrag(event, entry)}
								onDragStart={(event) => event.preventDefault()}
								onContextMenu={(event) => {
									event.preventDefault();
									setMenuFor(entry.app.id);
								}}
							>
								<span className={TILE(entry.app)}>
									<AppIcon name={entry.app.icon} url={entry.app.iconUrl} />
								</span>
								{entry.away === null ? (
									<span className="dk-run" aria-hidden="true" />
								) : (
									<span className="dk-where" aria-hidden="true">
										{entry.away}
									</span>
								)}
								{entry.badge > 0 ? (
									<span className="dk-badge">{entry.badge}</span>
								) : null}
								<span className="dk-tip" aria-hidden="true">
									{away ? `${entry.app.title} · ${away}` : entry.app.title}
								</span>
							</button>
							<DesktopMenu
								open={menuFor === entry.app.id}
								onOpenChange={(open) => setMenuFor(open ? entry.app.id : null)}
								side={
									vertical
										? prefs.dock.position === "left"
											? "right"
											: "left"
										: "top"
								}
								align="center"
								label={`${entry.app.title} menu`}
								items={menuItems(entry)}
								trigger={<span className="dk-anchor" aria-hidden="true" />}
							/>
						</div>
					);
				})}
			</div>
			{model.minimized.length > 0 ? <hr className="dk-sep" /> : null}
			{model.minimized.length > 0 ? (
				<div className="dk-scroll dk-mins" onWheel={onWheel} {...tips}>
					{model.minimized.map((win) => {
						// A web app window shows its own route's icon, as its running entry does.
						const app = model.apps.find((entry) =>
							entry.windows.some((w) => w.id === win.id),
						)?.app;
						if (!app) return null;
						const i = nextIndex();
						return (
							<div key={win.id} className="dk-slot">
								<button
									type="button"
									data-dock-item
									data-window={win.id}
									className="dk min"
									aria-label={
										win.desk === state.desk
											? `Restore ${titles.title(win)}`
											: `Restore ${titles.title(win)}, Desktop ${deskNumber(state, win.desk)}`
									}
									tabIndex={activeTab === i ? 0 : -1}
									onFocus={() => setTab(i)}
									onClick={() => store.dispatch({ type: "focus", id: win.id })}
								>
									<span className={TILE(app)}>
										<AppIcon name={app.icon} url={app.iconUrl} />
									</span>
									<span className="dk-tip" aria-hidden="true">
										{titles.title(win)}
									</span>
								</button>
							</div>
						);
					})}
				</div>
			) : null}
			<hr className="dk-sep" />
			{onDrawer ? (
				<div className="dk-slot">
					<button
						type="button"
						data-dock-item
						className="dk"
						aria-label="App Drawer"
						tabIndex={activeTab === launcherIndex ? 0 : -1}
						onFocus={() => setTab(launcherIndex)}
						onClick={onDrawer}
					>
						<span className="dk-t dk-tone-gray">
							<Icon name="grid" />
						</span>
						<span className="dk-tip" aria-hidden="true">
							App Drawer
						</span>
					</button>
				</div>
			) : null}
			<div className="dk-slot">
				<button
					type="button"
					data-dock-item
					className="dk"
					aria-label="Search"
					tabIndex={activeTab === searchIndex ? 0 : -1}
					onFocus={() => setTab(searchIndex)}
					onClick={onLauncher}
				>
					<span className="dk-t dk-tone-gray">
						<Icon name="search" />
					</span>
					<span className="dk-tip" aria-hidden="true">
						Search
					</span>
				</button>
			</div>
			<hr className="dk-sep" />
			<DeskSwitch
				roving={(offset) => {
					const i = searchIndex + 1 + offset;
					return {
						tabIndex: activeTab === i ? 0 : -1,
						onFocus: () => setTab(i),
					};
				}}
			/>
			{ghost
				? createPortal(
						<div
							className="wm-ghost"
							style={{ left: ghost.x - 75, top: ghost.y - 70 }}
							aria-hidden="true"
						>
							<span className={TILE(ghost.entry.app)}>
								<AppIcon
									name={ghost.entry.app.icon}
									url={ghost.entry.app.iconUrl}
								/>
							</span>
							{ghost.entry.app.title}
						</div>,
						barRef.current?.closest(".wm-desktop") ?? document.body,
					)
				: null}
		</div>
	);
}

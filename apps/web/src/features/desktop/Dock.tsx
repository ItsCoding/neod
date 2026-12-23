import clsx from "clsx";
import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	useRef,
	useState,
} from "react";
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
import { DesktopMenu } from "./DesktopMenu";
import {
	buildDockModel,
	type DockApp,
	dockClickAction,
	magnifiedSize,
	openApp,
} from "./dock-model";
import { type AppDef, refOfApp } from "./registry";
import { useChromeState, useSignal } from "./store";

/**
 * The Dock (spec 9.3): pinned apps, running apps that are not pinned, a separator, minimized windows, and the
 * launcher button. A `role="toolbar"` of buttons with a roving tab stop; arrow keys move between items.
 */

const TILE = (app: AppDef) => `dk-t dk-tone-${app.tone}`;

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
	const barRef = useRef<HTMLDivElement | null>(null);
	const centers = useRef<{ el: HTMLElement; x: number; y: number }[]>([]);

	const vertical = prefs.dock.position !== "bottom";
	const magnification =
		prefs.dock.magnification.enabled && prefs.animations === "full";
	const base = prefs.dock.size;

	function activate(entry: DockApp) {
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
				right: win.state === "minimized" ? "minimized" : undefined,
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

	function onPointerEnter() {
		const bar = barRef.current;
		if (!bar || !magnification) return;
		centers.current = [
			...bar.querySelectorAll<HTMLElement>("[data-dock-item]"),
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
	const activeTab = Math.min(tab, searchIndex);
	const style = { "--dk": `${base}px` } as CSSProperties;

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
			style={style}
			onKeyDown={onKeyDown}
			onPointerEnter={onPointerEnter}
			onPointerMove={onPointerMove}
			onPointerLeave={onPointerLeave}
		>
			{model.apps.map((entry) => {
				const i = nextIndex();
				const running = entry.windows.length > 0;
				return (
					<div key={entry.app.id} className="dk-slot">
						<button
							type="button"
							data-dock-item
							data-app={entry.app.id}
							className={clsx("dk", running && "run")}
							aria-label={entry.app.title}
							aria-pressed={entry.focused}
							tabIndex={activeTab === i ? 0 : -1}
							onFocus={() => setTab(i)}
							onClick={() => activate(entry)}
							onContextMenu={(event) => {
								event.preventDefault();
								setMenuFor(entry.app.id);
							}}
						>
							<span className={TILE(entry.app)}>
								<AppIcon name={entry.app.icon} url={entry.app.iconUrl} />
							</span>
							<span className="dk-run" aria-hidden="true" />
							{entry.badge > 0 ? (
								<span className="dk-badge">{entry.badge}</span>
							) : null}
							<span className="dk-tip" aria-hidden="true">
								{entry.app.title}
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
			{model.minimized.length > 0 ? <hr className="dk-sep" /> : null}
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
							aria-label={`Restore ${titles.title(win)}`}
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
		</div>
	);
}

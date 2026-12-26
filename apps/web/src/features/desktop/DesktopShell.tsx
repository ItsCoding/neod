import type {
	AppRef,
	AttentionItem,
	DesktopApp,
	DesktopSources,
	ServiceApp,
	UrlContext,
} from "@neo/shared";
import clsx from "clsx";
import {
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import "./desktop.css";
import type { IconName } from "@/components/icons";
import { GoOverrideContext } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { GoneApp } from "@/features/access/GoneApp";
import { DesktopWidgets } from "@/features/activity/DesktopWidgets";
import { AssistantNeeds } from "@/features/assistant/DockBadge";
import { MaintenanceBadge } from "@/features/maintenance/DockBadge";
import { appKeyOf } from "@/features/native/nav-model";
import { useRecentApps } from "@/features/native/recents";
import { hasTerminalCommand } from "@/features/terminal/commands";
import { windowNameOf } from "@/features/terminal/windows";
import { isUnencryptedRemote } from "@/lib/connection";
import { OpenServiceProvider } from "@/lib/open-service";
import { useShellEvent } from "@/lib/shell-events";
import { useTheme } from "@/lib/theme";
import { matchPage } from "@/pages";
import { AboutDialog } from "./AboutDialog";
import { type AppDialogState, AppDialogs } from "./AppDialogs";
import { AppDrawer, type DrawerActions } from "./AppDrawer";
import { focusedWindow, runShortcut } from "./actions";
import { describeChange } from "./announce";
import {
	buildRegistry,
	danglingRefs,
	iconRouteOf,
	placedRefs,
	type RegistryEntry,
	wantsTab,
	withoutRefs,
} from "./app-registry";
import { accentStyle, wallpaperStyle } from "./appearance";
import { dockBadges } from "./attention-model";
import {
	DesktopProvider,
	OpenHrefProvider,
	type ServiceIconOf,
	ServiceIconProvider,
	useController,
	useOpenHref,
	type WindowTitles,
	WindowTitlesProvider,
} from "./context";
import { DesktopIcons, rowsFor } from "./DesktopIcons";
import { DesktopsOverview } from "./DesktopsOverview";
import { Dock } from "./Dock";
import { deskNumber } from "./desk-model";
import { refOfWindow } from "./dock-model";
import { type ShortcutAction, useDesktopKeyboard } from "./keyboard";
import { useKeyboardHome } from "./keyboard-home";
import { Launcher, type LauncherItem } from "./Launcher";
import { launchEntry, openEntryInTab, tabProblem } from "./launch-entry";
import { lazyApp } from "./lazy";
import { DEFAULT_MIN_SIZE } from "./limits";
import { MenuBar, type StatusItem } from "./MenuBar";
import { openHref } from "./open-href";
import { launchService, serviceRefOf } from "./open-service";
import { loadLayout, startLayoutWriter } from "./persistence";
import { type DesktopPrefs, loadPrefs } from "./prefs";
import { createInitialState } from "./reducer";
import { type AppDef, findApp, type WindowContentProps } from "./registry";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { SnapAssist } from "./SnapAssist";
import { SnapBar } from "./SnapBar";
import { Splitters } from "./Splitters";
import { setServicePath } from "./service-path";
import { openServiceInTab } from "./service-tab";
import {
	applyPrefs,
	createController,
	createDesktopStore,
	type DesktopController,
	sameList,
	useChromeState,
	useSignal,
	useStoreSelector,
} from "./store";
import type { DesktopState, Rect } from "./types";
import { WindowFrame } from "./WindowFrame";
import { loadWindowOptions } from "./window-options";
import { appTitleOf, windowTitle } from "./window-title";

/** A page of Settings the launcher finds by name ("Access by network"). */
export type SettingsPageRef = {
	id: string;
	label: string;
	href: string;
	icon: IconName;
	sub: string;
	words?: string | undefined;
};

/** Menu bar height (px); the window layer starts below it. */
export const MENU_BAR_HEIGHT = 28;
/** Where "Desktop settings" leads: Appearance & Dock, the Settings page that holds the Dock, wallpaper, windows and theme. */
export const DESKTOP_SETTINGS_HREF = "/settings/appearance";
/** The keys that can bring another desktop into view. */
const SWITCHES_DESK = new Set<ShortcutAction["type"]>([
	"desk",
	"overview",
	"dock",
	"go",
]);
/** Space the Dock takes at its edge: icon size plus its padding and margin; an auto-hidden Dock takes none. */
const dockThickness = (prefs: DesktopPrefs) =>
	prefs.dock.autoHide ? 0 : prefs.dock.size + 36;

/** The window area inside the layer: the layer minus the Dock's edge. Windows maximize to it. */
export function computeArea(
	width: number,
	height: number,
	prefs: DesktopPrefs,
): Rect {
	const thickness = dockThickness(prefs);
	const { position } = prefs.dock;
	return {
		x: position === "left" ? thickness : 0,
		y: 0,
		w: Math.max(0, width - (position === "bottom" ? 0 : thickness)),
		h: Math.max(0, height - (position === "bottom" ? thickness : 0)),
	};
}

function estimateArea(prefs: DesktopPrefs): Rect {
	return computeArea(
		window.innerWidth,
		window.innerHeight - MENU_BAR_HEIGHT,
		prefs,
	);
}

/** A window's content: the app's lazy component, or a note when the app is gone. */
const WindowContent = memo(function WindowContent({
	app,
	apps,
	...props
}: WindowContentProps & { apps: readonly AppDef[] }) {
	const def = findApp(apps, app);
	if (!def) {
		return <GoneApp app={app} className="wm-gone" />;
	}
	const Content = lazyApp(def);
	return <Content app={app} {...props} />;
});

function WindowHost({
	id,
	apps,
	render,
}: {
	id: string;
	apps: readonly AppDef[];
	render?: (props: WindowContentProps) => ReactNode;
}) {
	const controller = useController();
	const app = useStoreSelector(controller.store, (s) => s.windows[id]?.app);
	const href = useStoreSelector(controller.store, (s) => s.windows[id]?.href);
	const svc = useStoreSelector(controller.store, (s) => s.windows[id]?.svc);
	if (!app) return null;
	const props = { id, app, href: href ?? null, svc: svc ?? null };
	return (
		<WindowFrame id={id}>
			{render ? render(props) : <WindowContent apps={apps} {...props} />}
		</WindowFrame>
	);
}

/**
 * The desktop: wallpaper, menu bar, the window layer, the Dock, the launcher and the keyboard model. It owns
 * the controller; milestone M3 supplies the real registry (`apps`, `renderWindow`), the status items and the
 * classic-view/log-out callbacks.
 */
export function DesktopShell({
	apps,
	pins,
	status,
	attention,
	settingsPages,
	renderWindow,
	onLocationChange,
	onDesktopSettings,
	onAbout,
	onLogout,
	onRefreshIcon,
	controller: provided,
	initialOpen,
	prefsKnown = true,
	serverPrefs,
	onPrefsChange,
	services,
	resolveService,
	customApps,
	canAddApps = true,
	sources,
	loaded,
	urlBase,
	children,
}: {
	/** The owner's custom apps (`desktop.apps.list`); undefined while unknown. */
	customApps?: readonly DesktopApp[];
	/** False without the `desktop` feature: "Add app" calls the server's desktop API, so it is not offered anywhere. */
	canAddApps?: boolean;
	/** Public names and direct ports (`desktop.sources.list`); undefined while unknown. */
	sources?: DesktopSources;
	/** Which lists of the registry have been answered: a pin of a list that has, and is not in it, is dropped. */
	loaded?: { services: boolean; sources: boolean; custom: boolean };
	/** The zone and the panel's names, for reading the address of a custom app. */
	urlBase?: { zone: string | null; panelOrigins: string[] };
	/** The server's preferences once loaded; the shell shows them from then on (the browser's mirror until then). */
	serverPrefs?: DesktopPrefs;
	/** Every preference change made in the shell (the Dock menu): the caller sends it to the server. */
	onPrefsChange?: (next: DesktopPrefs) => void;
	apps: readonly AppDef[];
	/** The gateway's routes (the launcher's Services section); undefined while unknown or when the feature is off. */
	services?: readonly ServiceApp[];
	/** Finds a route that is not in `services` yet (a deep link at startup); null when there is none. */
	resolveService?: (routeId: string) => Promise<ServiceApp | undefined>;
	/** Pins before the server's preferences are known (default: the browser's mirror of `placement.dock`). */
	pins?: readonly string[];
	status?: StatusItem[];
	/** What needs the owner (`attention.list`): each item badges the Dock icon of the app it points into. */
	attention?: readonly AttentionItem[];
	/** The pages of Settings the launcher finds by name (the visible sections of this host). */
	settingsPages?: readonly SettingsPageRef[];
	/** Custom content for a window instead of the app's lazy component. */
	renderWindow?: (props: WindowContentProps) => ReactNode;
	onLocationChange?: (href: string) => void;
	onDesktopSettings?: () => void;
	onAbout?: () => void;
	onLogout?: () => void;
	/** "Refresh icon" of a route's app (the caller asks the server); the menu item is absent without it. */
	onRefreshIcon?: (routeId: string) => void;
	/** Tests pass their own controller. */
	controller?: DesktopController;
	/** A page to open once the layout is restored (the `?open=` deep link). */
	initialOpen?: string | null;
	/**
	 * False while the server's preferences are still being read (the `desktop` feature is on): the start app is the owner's
	 * "Open at start", so it waits for them. A deep link does not wait.
	 */
	prefsKnown?: boolean;
	/** Mounted inside the desktop's providers, outside every window (the terminal's takeover toast). */
	children?: ReactNode;
}) {
	const toast = useToast();
	const toastRef = useRef(toast);
	toastRef.current = toast;
	const onPrefsChangeRef = useRef(onPrefsChange);
	onPrefsChangeRef.current = onPrefsChange;

	const [controller] = useState<DesktopController>(() => {
		if (provided) return provided;
		const prefs = loadPrefs(localStorage);
		const area = estimateArea(prefs);
		const layout = loadLayout(localStorage, {
			area,
			minOf: (app) => findApp(apps, app)?.minSize ?? DEFAULT_MIN_SIZE,
			isValid: (win) =>
				findApp(apps, win.app) !== undefined &&
				// A page window belongs to the app its page belongs to.
				(win.href === null || matchPage(win.href)?.page.app === win.app),
			keyOf: (win) => (win.href && appKeyOf(win.href, "desktop")) || win.key,
		});
		return createController({
			store: createDesktopStore(layout?.state ?? createInitialState(area)),
			// The Dock is the owner's synced arrangement (9.5), not part of the per-browser layout.
			pins: pins ?? prefs.placement.dock,
			prefs,
			storage: localStorage,
			windowOptions: loadWindowOptions(localStorage),
			onPrefsChange: (next) => onPrefsChangeRef.current?.(next),
			onLimit: () =>
				toastRef.current("Too many windows open", {
					kind: "warn",
					sub: "Close a window to open another.",
				}),
		});
	});

	// The server's value replaces the mirror the first paint used, and every later change from another place (the Settings
	// section). `setPrefs` itself does not come back through here: the cache already holds what it sent.
	useEffect(() => {
		if (!serverPrefs) return;
		if (JSON.stringify(serverPrefs) !== JSON.stringify(controller.prefs.get()))
			controller.prefs.set(serverPrefs);
		// The Dock is the server's `placement.dock`: a change that comes from elsewhere (another browser, "Reset desktop")
		// reaches the Dock here; one made in the Dock was already applied.
		if (
			JSON.stringify(serverPrefs.placement.dock) !==
			JSON.stringify(controller.pins.get())
		)
			controller.pins.set(serverPrefs.placement.dock);
	}, [serverPrefs, controller]);

	// `wm.open(href)`: one function for the launcher, the Dock, the blockers of the windows and the deep link.
	const open = useCallback(
		(href: string) => openHref(controller, apps, href),
		[controller, apps],
	);
	// A gateway route in a window. The list may not be loaded yet (a deep link).
	const openService = useCallback(
		(routeId: string, path?: string) => {
			if (path !== undefined) setServicePath(routeId, path);
			const launch = (service: ServiceApp | undefined) => {
				if (
					service &&
					wantsTab(controller.prefs.get(), service.routeId, customApps)
				)
					// The owner chose a browser tab for this app (it cannot run in a frame): with a ticket when it is desktop-only.
					void openServiceInTab(service, path).catch((error) =>
						toastRef.current(tabProblem(error), { kind: "warn" }),
					);
				else if (service) launchService(controller, apps, service);
				else
					toastRef.current("That app is not available", {
						kind: "warn",
						sub: "It may have been removed, or the gateway is off.",
					});
			};
			const known = services?.find((s) => s.routeId === routeId);
			if (known) launch(known);
			else if (resolveService) void resolveService(routeId).then(launch);
			else launch(undefined);
		},
		[controller, apps, services, resolveService, customApps],
	);
	// Components outside every window (menus, toasts) navigate by opening windows; each window resets this to null.
	const goOverride = useCallback((href: string) => void open(href), [open]);

	return (
		<DesktopProvider controller={controller}>
			<OpenHrefProvider value={open}>
				<OpenServiceProvider value={openService}>
					<GoOverrideContext.Provider value={goOverride}>
						<Desktop
							apps={apps}
							services={services}
							customApps={customApps}
							canAddApps={canAddApps}
							sources={sources}
							loaded={loaded}
							urlBase={urlBase}
							hasServerPrefs={serverPrefs !== undefined}
							savesPrefs={onPrefsChange !== undefined}
							openService={openService}
							status={status}
							attention={attention}
							settingsPages={settingsPages}
							renderWindow={renderWindow}
							onLocationChange={onLocationChange}
							onDesktopSettings={onDesktopSettings}
							onAbout={onAbout}
							onLogout={onLogout}
							onRefreshIcon={onRefreshIcon}
							persist={!provided}
							initialOpen={initialOpen ?? null}
							prefsKnown={prefsKnown}
							startApp={
								serverPrefs?.startApp ?? controller.prefs.get().startApp
							}
						/>
						{children}
					</GoOverrideContext.Provider>
				</OpenServiceProvider>
			</OpenHrefProvider>
		</DesktopProvider>
	);
}

function useAnnouncements(controller: DesktopController) {
	useEffect(() => {
		let prev = controller.store.getState();
		return controller.store.subscribe(() => {
			const next = controller.store.getState();
			const text = describeChange(prev, next);
			prev = next;
			if (text) controller.announce(text);
		});
	}, [controller]);
}

function Desktop({
	apps: builtinApps,
	services,
	customApps,
	canAddApps,
	sources,
	loaded,
	urlBase,
	hasServerPrefs,
	savesPrefs,
	openService,
	status,
	attention,
	settingsPages,
	renderWindow,
	onLocationChange,
	onDesktopSettings,
	onAbout,
	onLogout,
	onRefreshIcon,
	persist,
	initialOpen,
	prefsKnown,
	startApp,
}: {
	attention?: readonly AttentionItem[] | undefined;
	settingsPages?: readonly SettingsPageRef[] | undefined;
	apps: readonly AppDef[];
	services?: readonly ServiceApp[];
	customApps?: readonly DesktopApp[];
	canAddApps: boolean;
	sources?: DesktopSources;
	loaded?: { services: boolean; sources: boolean; custom: boolean };
	urlBase?: { zone: string | null; panelOrigins: string[] };
	hasServerPrefs: boolean;
	/** The preferences are kept on the server (`onPrefsChange` given, i.e. the `desktop` feature is on). */
	savesPrefs: boolean;
	openService: (routeId: string) => void;
	status?: StatusItem[];
	renderWindow?: (props: WindowContentProps) => ReactNode;
	onLocationChange?: (href: string) => void;
	onDesktopSettings?: () => void;
	onAbout?: () => void;
	onLogout?: () => void;
	onRefreshIcon?: (routeId: string) => void;
	persist: boolean;
	initialOpen: string | null;
	prefsKnown: boolean;
	startApp: "home" | "last";
}) {
	const controller = useController();
	const open = useOpenHref();
	const toast = useToast();
	const { store } = controller;
	const prefs = useSignal(controller.prefs);
	const pinned = useSignal(controller.pins);
	const drag = useSignal(controller.drag);
	const overview = useSignal(controller.overview);
	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	const shownDesk = useStoreSelector(store, (s) => s.desk);
	const live = useSignal(controller.live);
	const { toggle, theme } = useTheme();
	const layerRef = useRef<HTMLDivElement | null>(null);
	const [launcher, setLauncher] = useState(false);
	const [shortcuts, setShortcuts] = useState(false);
	const [logoutOpen, setLogoutOpen] = useState(false);
	const [aboutOpen, setAboutOpen] = useState(false);
	const [drawer, setDrawer] = useState(false);
	const [dialog, setDialog] = useState<AppDialogState | null>(null);
	const [rows, setRows] = useState(
		rowsFor(window.innerHeight - MENU_BAR_HEIGHT),
	);

	// The registry (spec 6): built-in apps, the gateway's routes, detected links and the owner's own apps, with the owner's
	// renames. The launcher, the Drawer, the Dock and the desktop icons are views of this one list.
	const urlContext = useMemo<UrlContext>(
		() => ({
			zone: urlBase?.zone ?? null,
			panelOrigins: [...(urlBase?.panelOrigins ?? []), window.location.origin],
			routes: (services ?? []).map((s) => ({
				routeId: s.routeId,
				label: s.label,
			})),
		}),
		[urlBase, services],
	);
	const registry = useMemo(
		() =>
			buildRegistry({
				apps: builtinApps,
				services,
				sources,
				custom: customApps,
				prefs,
				url: urlContext,
			}),
		[builtinApps, services, sources, customApps, prefs, urlContext],
	);
	// The icon a window of a gateway route shows in its title bar: the one the Dock and the Drawer show for that route.
	const iconOfService = useMemo<ServiceIconOf>(() => {
		const byRoute = new Map<string, string>();
		for (const entry of registry)
			if (entry.iconUrl && entry.service)
				byRoute.set(entry.service.routeId, entry.iconUrl);
		return (svc) => (svc ? byRoute.get(svc) : undefined);
	}, [registry]);
	const launchContext = useMemo(
		() => ({
			controller,
			apps: builtinApps,
			notify: (message: string) => toast(message, { kind: "warn" }),
		}),
		[controller, builtinApps, toast],
	);
	// The apps the Dock, the menu bar and the shortcuts see: the built-in ones with the owner's renames, plus an app of
	// its own for every pinned route, custom app or link.
	const apps = useMemo<readonly AppDef[]>(() => {
		const service = findApp(builtinApps, "service");
		const byRef = new Map(registry.map((e) => [e.ref, e]));
		const renamed = builtinApps.map((def) => {
			const entry = byRef.get(`builtin:${def.id}`);
			return entry && (entry.title !== def.title || entry.icon !== def.icon)
				? { ...def, title: entry.title, icon: entry.icon }
				: def;
		});
		// Without the services feature there is no window app, but links and custom apps still get their Dock entry: they
		// open in a browser tab, so the window fields below are never used.
		const extra: AppDef[] = [];
		for (const ref of pinned) {
			const entry = byRef.get(ref as AppRef);
			if (!entry || entry.kind === "builtin") continue;
			extra.push({
				id: entry.ref,
				ref: entry.ref,
				svc:
					entry.open.how === "window" || entry.open.how === "tab-service"
						? entry.open.service.routeId
						: undefined,
				title: entry.title,
				icon: entry.icon,
				iconUrl: entry.iconUrl,
				tone: entry.tone,
				single: true,
				defaultSize: service?.defaultSize ?? { w: 1000, h: 660 },
				minSize: service?.minSize ?? DEFAULT_MIN_SIZE,
				load: service?.load ?? (() => import("./ServiceWindow")),
				open: () => launchEntry(entry, launchContext),
			});
		}
		return [...renamed, ...extra];
	}, [builtinApps, registry, pinned, launchContext]);

	// "App — Page", the one name of a window in its title bar, the Window menu, the Dock menu and the palette (P-47).
	const windowTitles = useMemo<WindowTitles>(
		() => ({
			title: (win) => windowTitle(win, apps),
			appTitle: (win) => appTitleOf(win, apps),
		}),
		[apps],
	);

	// A ref of a list that has loaded and no longer knows it (a deleted stack, route or app) is dropped from the
	// arrangement once the server's preferences are in: a Dock pin, a desktop icon, a folder entry or a rename of nothing.
	useEffect(() => {
		if (!hasServerPrefs || !loaded) return;
		const gone = danglingRefs(
			placedRefs(prefs),
			registry,
			loaded,
			(sources?.publicNames ?? []).map((n) => `pub:${n.id}` as AppRef),
		);
		if (gone.size === 0) return;
		const next = withoutRefs(prefs, gone);
		controller.pins.set(next.placement.dock);
		controller.setPrefs(next);
	}, [hasServerPrefs, loaded, prefs, registry, sources, controller]);

	// "Desktop settings" opens the Settings app on its Desktop section. That section edits what the server keeps; without
	// the `desktop` feature (no `onPrefsChange`: the server refuses the desktop API) there is nothing there to set.
	const settingsApp = findApp(apps, "settings");
	const desktopSettings =
		onDesktopSettings ??
		(settingsApp && savesPrefs
			? () => void open(DESKTOP_SETTINGS_HREF)
			: undefined);
	const actions = useMemo<DrawerActions>(
		() => ({
			launch: (entry) => launchEntry(entry, launchContext),
			openInTab: (entry) => openEntryInTab(entry, launchContext),
			...(canAddApps ? { add: () => setDialog({ kind: "add" }) } : {}),
			edit: (entry) =>
				entry.custom && setDialog({ kind: "edit", app: entry.custom }),
			customize: (entry) => setDialog({ kind: "customize", entry }),
			remove: (entry) => setDialog({ kind: "delete", entry }),
			recheck: (entry) => setDialog({ kind: "recheck", entry }),
			...(onRefreshIcon
				? {
						refreshIcon: (entry: RegistryEntry) => {
							const routeId = iconRouteOf(entry);
							if (routeId) onRefreshIcon(routeId);
						},
					}
				: {}),
		}),
		[launchContext, onRefreshIcon, canAddApps],
	);
	const setPrefsNow = useCallback(
		(next: DesktopPrefs) => applyPrefs(controller, next),
		[controller],
	);

	const ids = useStoreSelector(
		store,
		(s) =>
			Object.keys(s.windows).sort(
				(a, b) => Number(a.slice(1)) - Number(b.slice(1)),
			),
		sameList,
	);

	// The window layer's size minus the Dock edge is the work area; every change re-clamps the windows.
	useLayoutEffect(() => {
		const layer = layerRef.current;
		if (!layer) return;
		const measure = () => {
			const rect = layer.getBoundingClientRect();
			if (rect.width === 0 || rect.height === 0) return;
			store.dispatch({
				type: "viewport",
				area: computeArea(rect.width, rect.height, controller.prefs.get()),
			});
			setRows(rowsFor(rect.height));
		};
		measure();
		// jsdom has no ResizeObserver; a window resize covers browsers that lack it as well.
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		observer?.observe(layer);
		window.addEventListener("resize", measure);
		const off = controller.prefs.subscribe(measure);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", measure);
			off();
		};
	}, [store, controller]);

	useEffect(() => {
		if (!persist) return;
		return startLayoutWriter(localStorage, store, controller.pins);
	}, [persist, store, controller]);
	useAnnouncements(controller);

	// The desktop's own messages (a window moved, a desktop closed).
	useEffect(() => {
		controller.onNotify = (text, action) =>
			toast(text, action ? { action } : undefined);
		return () => {
			controller.onNotify = undefined;
		};
	}, [controller, toast]);

	// Nothing stays behind on a desktop that is left: the picker, the offer, a captured keyboard.
	useEffect(() => {
		let desk = store.getState().desk;
		return store.subscribe(() => {
			const state = store.getState();
			const captured = controller.capture.get();
			if (captured && state.windows[captured]?.desk !== state.desk)
				controller.capture.set(null);
			if (state.desk === desk) return;
			desk = state.desk;
			controller.picker.set(null);
			controller.assist.set(null);
		});
	}, [store, controller]);

	// The keyboard never stays in a window that left the screen.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when another desktop is shown
	useLayoutEffect(() => {
		const active = document.activeElement as HTMLElement | null;
		if (active?.closest(".wm-win.is-away")) active.blur();
	}, [shownDesk]);

	useKeyboardHome(controller);

	// A click outside the window that captures the keyboard releases it.
	useEffect(() => {
		const onPointerDown = (event: PointerEvent) => {
			const id = controller.capture.get();
			if (!id) return;
			const target = event.target as Element | null;
			if (!target?.closest(`[data-wm-id="${id}"]`))
				controller.capture.set(null);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () =>
			document.removeEventListener("pointerdown", onPointerDown, true);
	}, [controller]);

	const openLauncher = useCallback(() => setLauncher(true), []);
	const openDrawer = useCallback(() => setDrawer(true), []);
	const openShortcuts = useCallback(() => setShortcuts(true), []);
	// A screen (a settings row) may ask for the list without having the dialog itself.
	useShellEvent("shortcuts", openShortcuts);

	// While something is carried, or a window fills the screen, the desktop under it must not change: the window would be
	// left behind, or the screen would turn black.
	const heldBack = (action: ShortcutAction) =>
		SWITCHES_DESK.has(action.type) &&
		(controller.drag.get().dragging || Boolean(document.fullscreenElement));

	useDesktopKeyboard({
		capture: () => controller.capture.get() !== null,
		onRelease: () => {
			controller.capture.set(null);
			controller.announce("Keyboard released");
		},
		// A dialog of a window that is not on screen is in nobody's way.
		overlayOpen: () =>
			[...document.querySelectorAll("[role='dialog'], [role='menu']")].some(
				(found) => !found.closest(".wm-win.is-away, .wm-win[hidden]"),
			),
		// With one desktop Alt and Left or Right stay the browser's Back and Forward.
		accepts: (action) => {
			// Taken, so that the browser does not act on it either.
			if (heldBack(action)) return true;
			// The Terminal's tab keys: only its front window, and not over an open dialog or menu there.
			if (action.type === "terminal") {
				const current = focusedWindow(store.getState());
				return (
					current?.app === "terminal" &&
					hasTerminalCommand(windowNameOf(current.key), action.command) &&
					![
						...document.querySelectorAll("[role='dialog'], [role='menu']"),
					].some((found) => {
						const win = found.closest("[data-wm-id]");
						return !win || win.getAttribute("data-wm-id") === current.id;
					})
				);
			}
			if (action.type === "desk") return store.getState().desks.length > 1;
			if (action.type === "overview")
				return action.open || controller.overview.get();
			return true;
		},
		onAction: (action) => {
			if (heldBack(action)) return;
			// A window brought forward by a key gets the keyboard, also from a desktop's number in the Dock.
			const active = document.activeElement as HTMLElement | null;
			if (
				(action.type === "cycle" || action.type === "dock") &&
				active?.matches("[data-desk-switch]")
			)
				active.blur();
			// Any other key acts on the desktop behind the overview: it closes first.
			if (action.type !== "overview") controller.overview.set(false);
			runShortcut(controller, action, {
				apps,
				openLauncher,
				openShortcuts,
				openDrawer,
			});
		},
	});

	// The apps this device used last: the one in front is remembered, and the Drawer offers those that are not open.
	const { recents, touch } = useRecentApps();

	// What the address bar names opens once, after the stored layout is back: the page of the loaded address (or `?open=`), else
	// the owner's "Open at start". An address that is not a page, or is a page of an app this host lacks, is the start app.
	const opened = useRef(false);
	useEffect(() => {
		if (opened.current) return;
		const routeId = initialOpen ? serviceRefOf(initialOpen) : null;
		if (routeId) {
			opened.current = true;
			openService(routeId);
			return;
		}
		if (initialOpen && open(initialOpen) !== null) {
			opened.current = true;
			return;
		}
		// The start app is the owner's choice, kept on the server: it waits for the answer (a deep link did not).
		if (!prefsKnown) return;
		opened.current = true;
		// Opening the start app never moves the view: where it has a window on another desktop, that one stays there.
		const { desk } = store.getState();
		const openHere = (href: string) => {
			const id = open(href);
			if (store.getState().desk !== desk)
				store.dispatch({ type: "gotoDesk", desk });
			return id;
		};
		const windowsOpen = Object.keys(store.getState().windows).length > 0;
		if (startApp === "last") {
			// The restored layout is the last session: it is left as it is. Without one, the app used last.
			if (windowsOpen) return;
			const id = recents
				.map((ref) => (ref.startsWith("builtin:") ? ref.slice(8) : null))
				.find((app) => app !== null && findApp(apps, app)?.launchHref);
			const href = id ? findApp(apps, id)?.launchHref : undefined;
			if (href && openHere(href) !== null) return;
		}
		const overviewPage = findApp(apps, "home")?.launchHref;
		if (overviewPage) openHere(overviewPage);
	}, [
		initialOpen,
		open,
		openService,
		store,
		startApp,
		prefsKnown,
		recents,
		apps,
	]);

	// The address bar follows the page of the focused window; a service window, and no window, have no page address.
	const pageOfFocus = (s: DesktopState) => {
		const win = focusedWindow(s);
		return win?.href && matchPage(win.href) ? win.href : null;
	};
	const focusedHref = useStoreSelector(store, pageOfFocus);
	const anyPage = useStoreSelector(store, (s) =>
		Object.values(s.windows).some((w) => w.href && matchPage(w.href)),
	);
	const onLocationChangeRef = useRef(onLocationChange);
	onLocationChangeRef.current = onLocationChange;
	const told = useRef<string | null>(null);
	// Read from the store, not from the render: the effect above may have opened the page of the address in this very commit.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the dependencies are the render's values, the effect reads the fresh ones
	useEffect(() => {
		const href = pageOfFocus(store.getState());
		if (!href) {
			// The last window with a page is gone, or the page named is on another desktop: the address goes back to `/`, so a
			// reload neither reopens what was closed nor moves the view.
			const s = store.getState();
			const pages = Object.values(s.windows).filter(
				(w) => w.href && matchPage(w.href),
			);
			const pageLeft =
				pages.some((w) => w.desk === s.desk) &&
				!pages.some((w) => w.desk !== s.desk && w.href === told.current);
			if (told.current && !pageLeft) {
				told.current = null;
				onLocationChangeRef.current?.("/");
			}
			return;
		}
		if (href === told.current) return;
		told.current = href;
		onLocationChangeRef.current?.(href);
	}, [focusedHref, anyPage, shownDesk, store]);

	const chrome = useChromeState(store);
	const focusedRef = chrome.focused
		? refOfWindow(
				chrome.windows[chrome.focused] ?? { app: "", svc: null },
				apps,
			)
		: null;
	useEffect(() => {
		if (focusedRef) touch(focusedRef);
	}, [focusedRef, touch]);
	const openApps = useMemo(
		() =>
			new Set(
				Object.values(chrome.windows)
					.map((win) => refOfWindow(win, apps))
					.filter((ref): ref is AppRef => ref !== null),
			),
		[chrome.windows, apps],
	);
	const launcherItems = useMemo<LauncherItem[]>(() => {
		// The registry: built-in apps, then a window for a gateway route (spec 5.7),
		// detected links and the owner's own apps. What the owner hid is not offered.
		const GROUP = {
			neo: "Apps",
			services: "Services",
			links: "Links",
			mine: "My apps",
		} as const;
		const items: LauncherItem[] = registry
			.filter((entry) => !entry.hidden)
			.map((entry) => ({
				id:
					entry.kind === "builtin"
						? `app:${entry.def?.id}`
						: entry.kind === "service" && entry.service
							? `svc:${entry.service.routeId}`
							: entry.ref,
				group: GROUP[entry.group],
				label: entry.title,
				icon: entry.icon,
				iconUrl: entry.iconUrl,
				tone: entry.tone,
				kw: entry.kw,
				sub: entry.sub,
				run: () => launchEntry(entry, launchContext),
			}));
		for (const app of apps) {
			for (const action of app.actions ?? []) {
				items.push({
					id: `action:${app.id}:${action.href}`,
					group: "Apps",
					label: action.label,
					icon: action.icon ?? app.icon,
					tone: app.tone,
					kw: app.title,
					sub: app.title,
					run: () => void open(action.href),
				});
			}
		}
		for (const settingsPage of settingsPages ?? []) {
			items.push({
				id: `settings:${settingsPage.id}`,
				group: "Settings",
				label: settingsPage.label,
				icon: settingsPage.icon,
				tone: "gray",
				kw: `settings ${settingsPage.words ?? ""} ${settingsPage.sub}`,
				sub: "Settings",
				run: () => void open(settingsPage.href),
			});
		}
		// An open window is a row of its own only when it says something the app's row does not: "Docker — immich", or one of
		// several windows of an app. "Overview" with "Overview Open window" under it was the same thing twice (P-48).
		const rowLabels = new Set(items.map((item) => item.label));
		for (const win of Object.values(chrome.windows)) {
			const app = findApp(apps, win.app);
			const label = windowTitles.title(win);
			if (app?.single !== false && rowLabels.has(label)) continue;
			items.push({
				id: `win:${win.id}`,
				group: "Windows",
				label,
				icon: app?.icon ?? "layers",
				iconUrl: app?.iconUrl ?? iconOfService(win.svc),
				tone: app?.tone,
				sub:
					win.desk !== chrome.desk
						? `Desktop ${deskNumber(chrome, win.desk)}`
						: win.state === "minimized"
							? "Minimized"
							: "Open window",
				run: () => store.dispatch({ type: "focus", id: win.id }),
			});
		}
		items.push(
			{
				id: "action:drawer",
				group: "Actions",
				label: "App Drawer",
				icon: "grid",
				kw: "apps launchpad folders arrange",
				run: () => setDrawer(true),
			},
			...(canAddApps
				? [
						{
							id: "action:add-app",
							group: "Actions" as const,
							label: "Add app",
							icon: "plus" as const,
							kw: "new custom shortcut link website device",
							run: () => setDialog({ kind: "add" }),
						},
					]
				: []),
			{
				id: "action:shortcuts",
				group: "Actions",
				label: "Keyboard shortcuts",
				icon: "keyboard",
				kw: "help keys",
				run: openShortcuts,
			},
			{
				id: "action:theme",
				group: "Actions",
				label: "Toggle theme",
				icon: "sun",
				kw: "dark light mode",
				run: toggle,
			},
		);
		return items;
	}, [
		apps,
		registry,
		iconOfService,
		launchContext,
		chrome,
		store,
		toggle,
		openShortcuts,
		open,
		canAddApps,
		settingsPages,
		windowTitles,
	]);

	return (
		<WindowTitlesProvider value={windowTitles}>
			<div
				ref={setRoot}
				className={clsx(
					"wm-desktop",
					drag.dragging && "wm-dragging",
					prefs.animations === "off" && "no-anim",
					prefs.animations === "reduced" && "reduce-anim",
				)}
				data-dock={prefs.dock.position}
				data-accent={prefs.accent}
				style={accentStyle(prefs.accent, theme)}
			>
				<div
					className="wm-wall"
					aria-hidden="true"
					data-wall={
						prefs.wallpaper.kind === "custom" ? "custom" : prefs.wallpaper.id
					}
					style={wallpaperStyle(prefs.wallpaper, theme)}
				/>
				<header className="wm-landmark">
					<MenuBar
						apps={apps}
						status={status}
						onLauncher={openLauncher}
						onShortcuts={openShortcuts}
						onDesktopSettings={desktopSettings}
						onAbout={onAbout ?? (() => setAboutOpen(true))}
						onSettings={
							settingsApp
								? () => void open(settingsApp.launchHref ?? "/settings")
								: undefined
						}
						onLogout={onLogout ? () => setLogoutOpen(true) : undefined}
					/>
					{isUnencryptedRemote() ? (
						<div className="wm-banner">
							<Banner kind="warn">
								This connection is not encrypted. Use the HTTPS address or
								Tailscale.
							</Banner>
						</div>
					) : null}
				</header>
				<main
					ref={layerRef}
					className="wm-windows"
					data-testid="window-layer"
					inert={overview}
					onPointerDown={(event) => {
						if (event.target === event.currentTarget)
							store.dispatch({ type: "blur" });
					}}
				>
					<DesktopWidgets enabled={apps.some((app) => app.id === "activity")} />
					<DesktopIcons
						entries={registry}
						prefs={prefs}
						onPrefs={setPrefsNow}
						rows={rows}
						actions={actions}
					/>
					<ServiceIconProvider value={iconOfService}>
						{ids.map((id) => (
							<WindowHost key={id} id={id} apps={apps} render={renderWindow} />
						))}
					</ServiceIconProvider>
					<Splitters />
					<SnapAssist apps={apps} />
					<SnapBar />
					{drag.snap ? (
						<div
							className="wm-snap"
							data-testid="snap-preview"
							style={{
								left: drag.snap.x,
								top: drag.snap.y,
								width: drag.snap.w,
								height: drag.snap.h,
							}}
						/>
					) : null}
				</main>
				<AssistantNeeds enabled={apps.some((app) => app.id === "assistant")}>
					{(needs) => (
						<MaintenanceBadge
							enabled={apps.some((app) => app.id === "maintenance")}
						>
							{(security) => (
								<aside
									className="wm-landmark"
									aria-label="Dock bar"
									inert={overview}
								>
									<Dock
										apps={apps}
										badges={dockBadges(attention ?? [], {
											assistant: needs,
											maintenance: security,
										})}
										serviceIcon={iconOfService}
										onLauncher={openLauncher}
										onDrawer={openDrawer}
										onAddApp={
											canAddApps ? () => setDialog({ kind: "add" }) : undefined
										}
									/>
								</aside>
							)}
						</MaintenanceBadge>
					)}
				</AssistantNeeds>
				<DesktopsOverview apps={apps} host={root} />
				<AppDrawer
					open={drawer}
					onOpenChange={setDrawer}
					entries={registry}
					prefs={prefs}
					onPrefs={setPrefsNow}
					rows={rows}
					actions={actions}
					recents={recents}
					openApps={openApps}
				/>
				<AppDialogs
					state={dialog}
					onClose={() => setDialog(null)}
					prefs={prefs}
					onPrefs={setPrefsNow}
					url={urlContext}
					pin={(ref) => controller.setPins([...controller.pins.get(), ref])}
				/>
				<Launcher
					open={launcher}
					onOpenChange={setLauncher}
					items={launcherItems}
				/>
				{aboutOpen ? <AboutDialog open onOpenChange={setAboutOpen} /> : null}
				<ShortcutsDialog
					open={shortcuts}
					onOpenChange={setShortcuts}
					apps={apps.map((app) => app.id)}
				/>
				<ConfirmDialog
					open={logoutOpen}
					onOpenChange={setLogoutOpen}
					title="Log out of neod?"
					message="You will need to sign in again on this device."
					confirmLabel="Log out"
					onConfirm={() => onLogout?.()}
				/>
				<div className="sr-only" aria-live="polite" role="status">
					<span key={live.n}>{live.text}</span>
				</div>
			</div>
		</WindowTitlesProvider>
	);
}

import type {
	AppRef,
	AttentionItem,
	DesktopApp,
	DesktopPrefs,
	DesktopSources,
	ServiceApp,
	UrlContext,
} from "@neo/shared";
import {
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { GoOverrideContext } from "@/components/shell/nav";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { AboutDialog } from "@/features/desktop/AboutDialog";
import { buildRegistry, wantsTab } from "@/features/desktop/app-registry";
import { dockBadges } from "@/features/desktop/attention-model";
import type { SettingsPageRef } from "@/features/desktop/DesktopShell";
import type { LauncherItem } from "@/features/desktop/Launcher";
import { tabProblem } from "@/features/desktop/launch-entry";
import { serviceRefOf } from "@/features/desktop/open-service";
import { loadPrefs, savePrefs } from "@/features/desktop/prefs";
import { type AppDef, findApp } from "@/features/desktop/registry";
import { setServicePath } from "@/features/desktop/service-path";
import { openServiceInTab } from "@/features/desktop/service-tab";
import { OpenServiceProvider } from "@/lib/open-service";
import { useAnySheetOpen } from "@/lib/sheet-presence";
import { matchPage } from "@/pages";
import { AccountSection } from "./AccountSection";
import { AppLibrary } from "./AppLibrary";
import type { AppId } from "./app-host";
import { PhoneAppHost } from "./PhoneAppHost";
import { PhoneDock } from "./PhoneDock";
import { phoneDockSlots, resolveSlots } from "./phone-dock-model";
import { launchOnPhone, refOfPhoneApp } from "./phone-launch";
import { initialPhoneState, phoneReducer, targetOfHref } from "./phone-model";
import { useRecentApps } from "./recents";
import { useVisualViewport } from "./viewport";
import "@/features/desktop/desktop.css";
import "./native.css";

export type PhoneShellProps = {
	apps: readonly AppDef[];
	/** The page or app to open once the shell is up (`/desktop?open=`). */
	initialOpen: string | null;
	/** The server's preferences once loaded (the pins of the phone dock live there). */
	serverPrefs?: DesktopPrefs | undefined;
	onPrefsChange?: ((next: DesktopPrefs) => void) | undefined;
	services?: readonly ServiceApp[] | undefined;
	customApps?: readonly DesktopApp[] | undefined;
	sources?: DesktopSources | undefined;
	/** The zone and the panel's names, for reading the address of a custom app. */
	urlBase?: { zone: string | null; panelOrigins: string[] } | undefined;
	/** Finds a route that is not in `services` yet (a deep link at startup); undefined: there is none. */
	resolveService?:
		| ((routeId: string) => Promise<ServiceApp | undefined>)
		| undefined;
	/**
	 * The page address of the app in front, at the start and after each move (the entry mirrors it into the address bar).
	 * Not called for a web app or the library: they have no page address.
	 */
	onLocationChange?: ((href: string) => void) | undefined;
	/**
	 * False while the server's preferences are still being read (the `desktop` feature is on): the start app is the owner's
	 * "Open at start", so it waits for them. A deep link does not wait.
	 */
	prefsKnown?: boolean | undefined;
	onLogout?: (() => void) | undefined;
	/** What needs the owner (`attention.list`): the Overview's dock icon shows how many, an app's icon how many point into it. */
	attention?: readonly AttentionItem[] | undefined;
	/** The pages of Settings the library's search finds by name. */
	settingsPages?: readonly SettingsPageRef[] | undefined;
	/** Mounted inside the shell's providers, outside every app (the terminal's takeover toast). */
	children?: ReactNode;
};

/** The shell's own width (the dock's slot count follows it); the window's until it has been measured. */
function useWidth(ref: RefObject<HTMLElement | null>): number {
	const [width, setWidth] = useState(() => window.innerWidth);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const measure = () => {
			const next = el.getBoundingClientRect().width;
			if (next > 0) setWidth(next);
		};
		measure();
		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", measure);
			return () => window.removeEventListener("resize", measure);
		}
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref]);
	return width;
}

/**
 * The phone's shell (native UI spec 6): one app in front, full screen, the dock below. Every app visited keeps its own
 * router (its screen stack) while another is in front; at most six without unsaved work stay mounted.
 */
export default function PhoneShell({
	apps,
	initialOpen,
	serverPrefs,
	onPrefsChange,
	services,
	customApps,
	sources,
	urlBase,
	resolveService,
	onLocationChange,
	prefsKnown = true,
	onLogout,
	attention,
	settingsPages,
	children,
}: PhoneShellProps) {
	const toast = useToast();
	const toastRef = useRef(toast);
	toastRef.current = toast;
	const rootRef = useRef<HTMLDivElement | null>(null);
	const width = useWidth(rootRef);
	const [state, dispatch] = useReducer(phoneReducer, initialPhoneState);
	const stateRef = useRef(state);
	stateRef.current = state;
	const [local, setLocal] = useState(() => loadPrefs(localStorage));
	const prefs = serverPrefs ?? local;
	const prefsRef = useRef(prefs);
	prefsRef.current = prefs;
	const { recents, touch } = useRecentApps();
	const [editing, setEditing] = useState(false);
	const [logoutOpen, setLogoutOpen] = useState(false);
	const [aboutOpen, setAboutOpen] = useState(false);
	// The soft keyboard (`--vvh`, `--kb`), the apps that asked for the whole screen, and the sheets that cover the dock.
	useVisualViewport();
	const [immersiveApps, setImmersiveApps] = useState<ReadonlySet<AppId>>(
		() => new Set(),
	);
	const setImmersiveOf = useCallback((app: AppId, on: boolean) => {
		setImmersiveApps((current) => {
			if (current.has(app) === on) return current;
			const next = new Set(current);
			if (on) next.add(app);
			else next.delete(app);
			return next;
		});
	}, []);
	const sheetOpen = useAnySheetOpen();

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
	// The registry: built-in apps, the gateway's routes, links and the owner's own apps (the library lists them all).
	const registry = useMemo(
		() =>
			buildRegistry({
				apps,
				services,
				sources,
				custom: customApps,
				prefs,
				url: urlContext,
			}),
		[apps, services, sources, customApps, prefs, urlContext],
	);
	// The apps this phone can open: the built-in apps of this host's features.
	const available = useMemo(
		() => new Set(apps.filter((app) => !app.hidden).map((app) => app.id)),
		[apps],
	);

	const openApp = useCallback(
		(app: AppId, href?: string) => {
			const { front: from, blocking, hrefs } = stateRef.current;
			// A tap on the app in front goes to its root; a screen that would lose unsaved work there stays, and says so.
			if (
				href === undefined &&
				from === app &&
				blocking.includes(app) &&
				hrefs[app] !== undefined &&
				hrefs[app] !== findApp(apps, app)?.launchHref
			)
				toastRef.current("This screen has unsaved work", {
					sub: "Save or discard it before you leave this screen.",
				});
			dispatch({
				type: "open",
				app,
				...(href !== undefined ? { href } : {}),
				...(from && from !== "library" && from !== app ? { from } : {}),
			});
		},
		[apps],
	);
	// A link or a menu outside every app: the owning app comes forward at that screen.
	const openHref = useCallback(
		(href: string) => {
			const target = targetOfHref(href, available);
			if (target) openApp(target.app, target.href);
		},
		[available, openApp],
	);

	// A gateway route is an app of its own, unless the owner keeps it in a browser tab. It may not be in the list yet (a deep link).
	const openService = useCallback(
		(routeId: string, path?: string): Promise<boolean> => {
			if (path !== undefined) setServicePath(routeId, path);
			const launch = (service: ServiceApp | undefined): boolean => {
				if (!service) {
					toastRef.current("That app is not available", {
						kind: "warn",
						sub: "It may have been removed, or the gateway is off.",
					});
					return false;
				}
				if (wantsTab(prefsRef.current, service.routeId, customApps)) {
					void openServiceInTab(service, path).catch((error) =>
						toastRef.current(tabProblem(error), { kind: "warn" }),
					);
					return true;
				}
				openApp(`svc:${service.routeId}`);
				return true;
			};
			const known = services?.find((s) => s.routeId === routeId);
			if (known) return Promise.resolve(launch(known));
			if (resolveService) return resolveService(routeId).then(launch);
			return Promise.resolve(launch(undefined));
		},
		[customApps, services, resolveService, openApp],
	);
	const openServiceVoid = useCallback(
		(routeId: string, path?: string) => void openService(routeId, path),
		[openService],
	);

	// The first app: the deep link, else the owner's "Open at start" (the Overview, or the app used last), else whatever the host has.
	const started = useRef(false);
	const startedOn = useRef<AppId | null>(null);
	useEffect(() => {
		if (started.current) return;
		const startDefault = () => {
			if (stateRef.current.front !== null) return;
			const last =
				prefsRef.current.startApp === "last"
					? recents
							.map((ref) => (ref.startsWith("builtin:") ? ref.slice(8) : null))
							.find((id) => id !== null && available.has(id))
					: undefined;
			const first =
				last ?? (available.has("home") ? "home" : [...available][0]);
			if (first) {
				// The app used last is already the first recent: touching it again changes nothing.
				startedOn.current = first as AppId;
				openApp(first as AppId);
			}
		};
		const routeId = initialOpen ? serviceRefOf(initialOpen) : null;
		if (routeId) {
			started.current = true;
			void openService(routeId).then((ok) => {
				if (!ok) startDefault();
			});
			return;
		}
		const target = initialOpen ? targetOfHref(initialOpen, available) : null;
		if (target) {
			started.current = true;
			openApp(target.app, target.href);
			return;
		}
		// The start app is the owner's choice, kept on the server: it waits for the answer (a deep link did not).
		if (!prefsKnown) return;
		started.current = true;
		startDefault();
	}, [initialOpen, available, recents, openApp, openService, prefsKnown]);

	// The app in front is the one used last.
	const front = state.front;
	useEffect(() => {
		if (!front || front === "library") return;
		// The app the shell started on by itself is not a choice of the owner: it does not move the dock.
		if (front === startedOn.current) {
			startedOn.current = null;
			return;
		}
		touch(refOfPhoneApp(front));
	}, [front, touch]);

	// Opening an app from the dock or the library: the same entries the desktop launches, but a gateway route is an app here.
	const openRef = useCallback(
		(ref: AppRef) => {
			const entry = registry.find((e) => e.ref === ref);
			if (!entry) return;
			launchOnPhone(entry, {
				openApp: (app) => openApp(app),
				notify: (message) => toastRef.current(message, { kind: "warn" }),
			});
		},
		[registry, openApp],
	);

	// The dock: built-in apps and web apps. Pins are a desktop preference, the recents are this device's.
	const phoneRefs = useMemo(
		() =>
			registry
				.filter(
					(e) =>
						!e.hidden &&
						(e.kind === "builtin" ||
							(e.kind === "service" && e.open.how === "window")),
				)
				.map((e) => e.ref),
		[registry],
	);
	const slotCount = resolveSlots(prefs.phoneDock.slots, width);
	const dockSlots = useMemo(
		() =>
			phoneDockSlots({
				slots: slotCount,
				pins: prefs.phoneDock.pins,
				recents,
				available: phoneRefs,
			}),
		[slotCount, prefs.phoneDock.pins, recents, phoneRefs],
	);
	const setPins = useCallback(
		(pins: AppRef[]) => {
			const next: DesktopPrefs = {
				...prefsRef.current,
				phoneDock: { ...prefsRef.current.phoneDock, pins },
			};
			setLocal(next);
			savePrefs(localStorage, next);
			onPrefsChange?.(next);
		},
		[onPrefsChange],
	);

	// What the library's search finds besides apps: the pages the apps offer ("New machine") and the pages of Settings.
	const pages = useMemo<LauncherItem[]>(
		() => [
			...apps.flatMap((app) =>
				(app.actions ?? []).map((action) => ({
					id: `action:${app.id}:${action.href}`,
					group: "Apps" as const,
					label: action.label,
					icon: action.icon ?? app.icon,
					tone: app.tone,
					kw: app.title,
					sub: app.title,
					run: () => openHref(action.href),
				})),
			),
			...(settingsPages ?? []).map((page) => ({
				id: `settings:${page.id}`,
				group: "Settings" as const,
				label: page.label,
				icon: page.icon,
				tone: "gray",
				kw: `settings ${page.words ?? ""} ${page.sub}`,
				sub: "Settings",
				run: () => openHref(page.href),
			})),
		],
		[apps, openHref, settingsPages],
	);
	// The badges of the dock: the items that need attention, by the app they point into (the Overview: all of them).
	const dockBadgeOf = useMemo(() => {
		const byApp = dockBadges(attention ?? [], {}, { overviewTotal: true });
		return Object.fromEntries(
			Object.entries(byApp).map(([app, count]) => [`builtin:${app}`, count]),
		) as Record<string, number>;
	}, [attention]);

	const startEditing = useCallback(() => {
		setEditing(true);
		if (stateRef.current.front === "library") dispatch({ type: "library" });
	}, []);
	const toggleLibrary = useCallback(() => {
		setEditing(false);
		dispatch({ type: "library" });
	}, []);
	const openFromDock = useCallback(
		(ref: AppRef) => {
			setEditing(false);
			openRef(ref);
		},
		[openRef],
	);

	const hrefOf = (app: AppId): string =>
		state.hrefs[app] ?? findApp(apps, app)?.launchHref ?? "";
	const frontApp = front && front !== "library" ? front : null;
	// The address bar follows the app in front. The library and a web app are no page: the address stays where it was.
	const frontHref =
		frontApp && matchPage(hrefOf(frontApp)) ? hrefOf(frontApp) : null;
	const onLocationChangeRef = useRef(onLocationChange);
	onLocationChangeRef.current = onLocationChange;
	useEffect(() => {
		if (frontHref) onLocationChangeRef.current?.(frontHref);
	}, [frontHref]);

	return (
		<GoOverrideContext.Provider value={openHref}>
			<OpenServiceProvider value={openServiceVoid}>
				<div
					ref={rootRef}
					className="nx-phone"
					data-testid="phone-shell"
					data-open={initialOpen ?? ""}
				>
					<main className="nx-phone-apps">
						{state.order.map((app) => (
							<PhoneAppHost
								key={app}
								app={app}
								href={hrefOf(app)}
								visible={state.front === app}
								def={findApp(apps, app)}
								onNavigated={(href) =>
									dispatch({ type: "navigated", app, href })
								}
								openOther={openHref}
								onBack={() => dispatch({ type: "back", app })}
								onImmersive={(on) => setImmersiveOf(app, on)}
								onKeep={(on, blocks) =>
									dispatch({ type: "keep", app, on, blocks })
								}
							/>
						))}
						{front === "library" ? (
							<div className="nx-phone-lib">
								<AppLibrary
									entries={registry}
									prefs={prefs}
									pages={pages}
									pins={prefs.phoneDock.pins}
									slotCount={slotCount}
									onOpen={openRef}
									onEditDock={startEditing}
									onPinsChange={setPins}
									footer={
										<AccountSection
											onAbout={() => setAboutOpen(true)}
											onLogout={
												onLogout ? () => setLogoutOpen(true) : undefined
											}
										/>
									}
								/>
							</div>
						) : null}
					</main>
					<PhoneDock
						slots={dockSlots}
						slotCount={slotCount}
						entries={registry}
						front={frontApp}
						libraryOpen={front === "library"}
						badges={dockBadgeOf}
						editing={editing}
						onEditingChange={setEditing}
						onOpen={openFromDock}
						onLibrary={toggleLibrary}
						pins={prefs.phoneDock.pins}
						onPinsChange={setPins}
						away={
							frontApp && immersiveApps.has(frontApp)
								? "immersive"
								: sheetOpen
									? "sheet"
									: null
						}
					/>
					{children}
				</div>
				{aboutOpen ? <AboutDialog open onOpenChange={setAboutOpen} /> : null}
				<ConfirmDialog
					open={logoutOpen}
					onOpenChange={setLogoutOpen}
					title="Log out of neod?"
					message="You will need to sign in again on this device."
					confirmLabel="Log out"
					onConfirm={() => onLogout?.()}
				/>
			</OpenServiceProvider>
		</GoOverrideContext.Provider>
	);
}

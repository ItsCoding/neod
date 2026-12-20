import {
	type AppRef,
	classifyUrl,
	type DesktopApp,
	type DesktopPrefs,
	panelOrigin as gatewayPanelOrigin,
	PHONE_DOCK_MAX_SLOTS,
	type ServiceApp,
	type UrlClass,
	type UrlContext,
	zoneOf,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/dialog";
import { Empty } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useAppHost, useImmersive } from "@/features/native/app-host";
import { NavBar } from "@/features/native/NavBar";
import { type ScreenAction, useScreen } from "@/features/native/ScreenChrome";
import { useGatewayNames, useServices } from "@/features/services/queries";
import { serviceTitleOf } from "@/features/services/titles";
import { useFeatures } from "@/lib/features";
import { useShellOpenService } from "@/lib/open-service";
import { useWindow } from "@/lib/window";
import { type AppDialogState, AppDialogs } from "./AppDialogs";
import { AppIcon } from "./AppIcon";
import { wantsTab } from "./app-registry";
import { customAppsKey } from "./apps-api";
import { onBrowserTabRequest } from "./browser-launch";
import { useOptionalController } from "./context";
import { tabProblem } from "./launch-entry";
import { desktopPrefsKey, useDesktopPrefs } from "./prefs-api";
import type { WindowContentProps } from "./registry";
import { openExternal, openServiceInTab } from "./service-tab";
import { applyPrefs, useSignal } from "./store";
import { WebAppFrame } from "./WebAppFrame";
import { WebView } from "./WebView";

/** Tabs per Browser window; every tab with an app keeps its frame, and the desktop allows 8 frames in all. */
export const MAX_TABS = 8;

type View =
	| { kind: "start" }
	| { kind: "service"; service: ServiceApp; path: string }
	| { kind: "tabbed"; service: ServiceApp; path: string }
	| { kind: "tab"; result: Extract<UrlClass, { kind: "external" | "lan" }> }
	| { kind: "panel" }
	| { kind: "refused"; message: string };

type Tab = { id: number; input: string; view: View; reload: number };

const newTab = (id: number): Tab => ({
	id,
	input: "",
	view: { kind: "start" },
	reload: 0,
});

function titleOf(tab: Tab, all: readonly ServiceApp[]): string {
	switch (tab.view.kind) {
		case "service":
		case "tabbed":
			return serviceTitleOf(tab.view.service, all);
		case "tab":
			return new URL(tab.view.result.url).host;
		case "start":
			return "New tab";
		default:
			return "Not opened";
	}
}

/** The tab strip: one tab per open app or page with its close button, and New tab. */
function TabStrip({
	className,
	tabs,
	activeId,
	services,
	onSelect,
	onClose,
	onAdd,
}: {
	/** `is-list`: the strip as a list of rows (the phone's tab sheet). */
	className?: string;
	tabs: readonly Tab[];
	activeId: number;
	services: readonly ServiceApp[];
	onSelect: (id: number) => void;
	onClose: (id: number) => void;
	onAdd: () => void;
}) {
	return (
		<div
			className={clsx("br-tabs", className)}
			role="tablist"
			aria-label="Tabs"
		>
			{tabs.map((tab) => (
				<div
					key={tab.id}
					className="br-tab"
					data-active={tab.id === activeId || undefined}
				>
					<button
						type="button"
						role="tab"
						aria-selected={tab.id === activeId}
						className="br-tab-b"
						onClick={() => onSelect(tab.id)}
					>
						{titleOf(tab, services)}
					</button>
					<button
						type="button"
						className="br-tab-x"
						aria-label={`Close tab ${titleOf(tab, services)}`}
						onClick={() => onClose(tab.id)}
					>
						<Icon name="x" size="sm" />
					</button>
				</div>
			))}
			{className?.includes("is-list") ? (
				<Button icon="plus" disabled={tabs.length >= MAX_TABS} onClick={onAdd}>
					New tab
				</Button>
			) : (
				<Button
					size="sm"
					variant="ghost"
					iconOnly
					icon="plus"
					aria-label="New tab"
					disabled={tabs.length >= MAX_TABS}
					onClick={onAdd}
				/>
			)}
		</div>
	);
}

/**
 * The dialogs of "Add app", over the Browser. The desktop's preferences are the controller's; the pin goes to the Dock.
 * They open inside the window's own layer, so they are modal to the Browser only.
 */
function BrowserDialogs({
	state,
	onClose,
	url,
}: {
	state: AppDialogState | null;
	onClose: () => void;
	url: UrlContext;
}) {
	const controller = useOptionalController();
	if (!state) return null;
	return controller ? (
		<ControllerDialogs
			controller={controller}
			state={state}
			onClose={onClose}
			url={url}
		/>
	) : (
		<ServerDialogs state={state} onClose={onClose} url={url} />
	);
}

/** On the phone there is no desktop controller: the server's preferences, written the way the phone dock writes them. */
function ServerDialogs({
	state,
	onClose,
	url,
}: {
	state: AppDialogState;
	onClose: () => void;
	url: UrlContext;
}) {
	const client = useQueryClient();
	const toast = useToast();
	const { prefs, save } = useDesktopPrefs();
	if (!prefs) return null;
	return (
		<AppDialogs
			state={state}
			onClose={onClose}
			prefs={prefs}
			onPrefs={save}
			url={url}
			// "Pin to the Dock" is the phone dock's pin; the app is saved first, so this reads the preferences as they are now.
			pin={(ref) => {
				const now = client.getQueryData<DesktopPrefs>(desktopPrefsKey) ?? prefs;
				const pins = now.phoneDock.pins;
				if (pins.includes(ref as AppRef)) return;
				if (pins.length >= PHONE_DOCK_MAX_SLOTS - 1) {
					// The app is added all the same; the owner is told why it is not in the dock.
					toast("The dock is full. Unpin an app to pin this one.", {
						kind: "warn",
					});
					return;
				}
				save({
					...now,
					phoneDock: { ...now.phoneDock, pins: [...pins, ref as AppRef] },
				});
			}}
		/>
	);
}

function ControllerDialogs({
	controller,
	state,
	onClose,
	url,
}: {
	controller: NonNullable<ReturnType<typeof useOptionalController>>;
	state: AppDialogState;
	onClose: () => void;
	url: UrlContext;
}) {
	const prefs = useSignal(controller.prefs);
	return (
		<AppDialogs
			state={state}
			onClose={onClose}
			prefs={prefs}
			onPrefs={(next) => applyPrefs(controller, next)}
			url={url}
			pin={(ref) => controller.setPins([...controller.pins.get(), ref])}
		/>
	);
}

/**
 * The Browser app (spec 9.6, native UI 9.11): the one window for arbitrary addresses, with its tabs in the title bar and a
 * tabbed address bar over the same `WebView` as web app windows. It frames only neo-routed addresses (a known route of the
 * gateway under the zone). Every other http(s) address opens in a real browser tab with no handle on the panel, and says
 * so; the panel, other schemes, credentials, special addresses and look-alike names are refused (`classifyUrl`). The
 * panel's CSP (`frame-src https://*.<zone>`) is what enforces the zone rule if this code ever has a bug. The start page's
 * tiles open each app in its own window (the owner's answer), not in a Browser tab.
 */
export default function BrowserApp({
	panelOrigin = window.location.origin,
}: Partial<WindowContentProps> & {
	/** The panel's origin; the browser's own by default (tests). */
	panelOrigin?: string;
}) {
	const services = useServices();
	const controller = useOptionalController();
	const client = useQueryClient();
	const gateway = useGatewayNames();
	const names = gateway.data?.names ?? null;
	const ctx = useMemo<UrlContext>(
		() => ({
			zone: names ? zoneOf(names) : null,
			panelOrigins: [
				panelOrigin,
				...(names ? [gatewayPanelOrigin(names)] : []),
			],
			routes: (services.data ?? []).map((s) => ({
				routeId: s.routeId,
				label: s.label,
			})),
		}),
		[names, services.data, panelOrigin],
	);

	const win = useWindow();
	const shellOpen = useShellOpenService();
	const canAddApps = Boolean(useFeatures()?.includes("desktop"));
	const [dialog, setDialog] = useState<AppDialogState | null>(null);

	const seq = useRef(1);
	const [tabs, setTabs] = useState<Tab[]>(() => [newTab(1)]);
	const [activeId, setActiveId] = useState(1);
	const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

	const patch = (id: number, change: Partial<Tab>) =>
		setTabs((all) => all.map((t) => (t.id === id ? { ...t, ...change } : t)));

	// Several launches can arrive before the next render (the ones that waited for the window): each adds on the tabs of the
	// one before, so `latest` is advanced here and refreshed by every render.
	const latest = useRef(tabs);
	latest.current = tabs;
	function addTab() {
		if (latest.current.length >= MAX_TABS) return;
		seq.current += 1;
		const tab = newTab(seq.current);
		latest.current = [...latest.current, tab];
		setTabs(latest.current);
		setActiveId(tab.id);
	}

	function closeTab(id: number) {
		if (tabs.length === 1) {
			patch(id, { input: "", view: { kind: "start" } });
			return;
		}
		const at = tabs.findIndex((t) => t.id === id);
		const rest = tabs.filter((t) => t.id !== id);
		setTabs(rest);
		if (id === activeId)
			setActiveId((rest[Math.max(0, at - 1)] ?? rest[0])?.id ?? 1);
	}

	function openService(id: number, service: ServiceApp, path = "/") {
		const custom = client.getQueryData<DesktopApp[]>(customAppsKey);
		// The owner's choices: the desktop controller's, or on the phone the server's as the shell loaded them.
		const prefs =
			controller?.prefs.get() ??
			client.getQueryData<DesktopPrefs>(desktopPrefsKey);
		if (prefs && wantsTab(prefs, service.routeId, custom)) {
			// The owner chose a browser tab for this app (it cannot run in a frame): no frame is made, and the ticket of a
			// desktop-only app comes first. A refusal (the gateway lock is missing) is shown in the tab with the server's words.
			patch(id, {
				input: `${service.origin}${path === "/" ? "" : path}`,
				view: { kind: "tabbed", service, path },
			});
			void openServiceInTab(service, path).catch((error) =>
				patch(id, {
					view: { kind: "refused", message: tabProblem(error) },
				}),
			);
			return;
		}
		patch(id, {
			input: `${service.origin}${path === "/" ? "" : path}`,
			view: { kind: "service", service, path },
		});
	}

	function go(id: number, text: string) {
		const result = classifyUrl(text, ctx);
		switch (result.kind) {
			case "service": {
				const service = services.data?.find(
					(s) => s.routeId === result.routeId,
				);
				if (service) openService(id, service, result.path);
				return;
			}
			case "external":
			case "lan":
				// A real tab, from the click that submitted the address: no handle on the panel, no referrer.
				openExternal(result.url);
				patch(id, { input: result.url, view: { kind: "tab", result } });
				return;
			case "panel":
				patch(id, { input: text, view: { kind: "panel" } });
				return;
			case "refused":
				patch(id, {
					input: text,
					view: { kind: "refused", message: result.message },
				});
				return;
		}
	}

	// A second launch of the Browser while its window is open (the launcher, the drawer): a new tab (at most eight).
	const launchRef = useRef<() => void>(() => {});
	launchRef.current = addTab;
	// Only the Browser's own window (key `browser`) takes it: a layout saved by an older version can restore `browser:N` windows.
	const takesLaunches = win === null || win.key === "browser";
	useEffect(
		() =>
			takesLaunches
				? onBrowserTabRequest(() => launchRef.current())
				: undefined,
		[takesLaunches],
	);

	const strip: ReactNode = active ? (
		<TabStrip
			tabs={tabs}
			activeId={active.id}
			services={services.data ?? []}
			onSelect={setActiveId}
			onClose={closeTab}
			onAdd={addTab}
		/>
	) : null;
	// In a window the strip is the title bar's (with "Add app" as the page action); anywhere else it is the page's own.
	const inTitleBar = win !== null;
	useScreen(
		inTitleBar
			? {
					title: "Browser",
					titleBar: strip,
					actions: canAddApps
						? [
								{
									id: "add-app",
									label: "Add app",
									// not the "+" of New tab, which sits in the same bar
									icon: "grid",
									onSelect: () => setDialog({ kind: "add" }),
								},
							]
						: [],
				}
			: null,
	);

	// On the phone an open page is immersive (the dock goes away) and the Browser draws its own top bar over it.
	const phone = useAppHost()?.kind === "phone";
	const [tabsOpen, setTabsOpen] = useState(false);
	const opened = phone && active !== undefined && active.view.kind !== "start";
	useImmersive(opened);

	if (!active) return null;
	const submit = (event: FormEvent) => {
		event.preventDefault();
		go(active.id, active.input);
	};
	const home = () => patch(active.id, { input: "", view: { kind: "start" } });
	const phoneActions: ScreenAction[] = [
		...(canAddApps && !opened
			? [
					{
						id: "add-app",
						label: "Add app",
						icon: "plus" as const,
						onSelect: () => setDialog({ kind: "add" }),
					},
				]
			: []),
		{
			id: "tabs",
			label: "Tabs",
			icon: "layers",
			onSelect: () => setTabsOpen(true),
		},
	];

	return (
		<WebAppFrame app="browser">
			<div className="br">
				{phone ? (
					<NavBar
						backLabel={opened ? "Apps" : null}
						onBack={home}
						title={titleOf(active, services.data ?? [])}
						titleVisible
						actions={phoneActions}
						onAction={(action) => action.onSelect?.()}
					/>
				) : inTitleBar ? null : (
					strip
				)}
				<form className="br-bar" onSubmit={submit}>
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="dashboard"
						aria-label="Home"
						type="button"
						onClick={() =>
							patch(active.id, { input: "", view: { kind: "start" } })
						}
					/>
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="refresh"
						aria-label="Reload"
						type="button"
						disabled={active.view.kind !== "service"}
						onClick={() => patch(active.id, { reload: active.reload + 1 })}
					/>
					<input
						className="br-url mono"
						aria-label="Address"
						placeholder="Search your apps or type an address"
						spellCheck={false}
						autoCapitalize="off"
						autoComplete="off"
						value={active.input}
						onChange={(e) => patch(active.id, { input: e.target.value })}
					/>
					{active.view.kind === "service" ? (
						<Button
							size="sm"
							variant="ghost"
							iconOnly
							icon="external-link"
							aria-label="Open in new tab"
							type="button"
							onClick={() => {
								const view = active.view;
								if (view.kind === "service")
									void openServiceInTab(view.service, view.path).catch(
										(error) =>
											patch(active.id, {
												view: { kind: "refused", message: tabProblem(error) },
											}),
									);
							}}
						/>
					) : null}
				</form>
				<div className="br-body">
					{tabs.map((tab) => (
						<div key={tab.id} className="br-page" hidden={tab.id !== active.id}>
							<TabPage
								tab={tab}
								services={services.data ?? []}
								loading={services.isPending}
								panelOrigin={panelOrigin}
								// Each app of the start page runs in its own window (the shell's opener); without a shell it frames in the tab.
								onService={(service) =>
									shellOpen
										? shellOpen(service.routeId)
										: openService(tab.id, service)
								}
								onRefused={(message) =>
									patch(tab.id, { view: { kind: "refused", message } })
								}
							/>
						</div>
					))}
				</div>
				{phone ? (
					<Sheet open={tabsOpen} onOpenChange={setTabsOpen} title="Tabs">
						<TabStrip
							className="is-list"
							tabs={tabs}
							activeId={active.id}
							services={services.data ?? []}
							onSelect={(id) => {
								setActiveId(id);
								setTabsOpen(false);
							}}
							onClose={closeTab}
							onAdd={() => {
								addTab();
								setTabsOpen(false);
							}}
						/>
					</Sheet>
				) : null}
				<BrowserDialogs
					state={dialog}
					onClose={() => setDialog(null)}
					url={ctx}
				/>
			</div>
		</WebAppFrame>
	);
}

function TabPage({
	tab,
	services,
	loading,
	panelOrigin,
	onService,
	onRefused,
}: {
	tab: Tab;
	services: readonly ServiceApp[];
	panelOrigin: string;
	loading: boolean;
	onService: (service: ServiceApp) => void;
	/** A browser tab that the server refused to open (the gateway lock is missing): shown in place of the page. */
	onRefused: (message: string) => void;
}) {
	const { view } = tab;
	switch (view.kind) {
		case "service":
			return (
				<WebView
					service={view.service}
					panelOrigin={panelOrigin}
					path={view.path}
					reloadKey={tab.reload}
				/>
			);
		case "tabbed":
			return (
				<Empty
					icon="external-link"
					title={`${view.service.title} opened in a browser tab`}
					text="You chose a browser tab for this app: it cannot run inside a frame. It runs there at its own address."
					actions={
						<Button
							icon="external-link"
							onClick={() =>
								void openServiceInTab(view.service, view.path).catch((error) =>
									onRefused(tabProblem(error)),
								)
							}
						>
							Open again
						</Button>
					}
				/>
			);
		case "tab": {
			const lan = view.result.kind === "lan";
			const host = new URL(view.result.url).host;
			return (
				<Empty
					icon="external-link"
					title={`${host} opened in a new tab`}
					text={
						lan
							? "This is a device on your network. It speaks plain http or has its own certificate, so it cannot be shown inside neod; it opened in a browser tab instead."
							: "The Browser only shows apps that neod itself serves. Every other address opens in a browser tab, where the site has no way to reach neod."
					}
					actions={
						<Button
							icon="external-link"
							onClick={() => openExternal(view.result.url)}
						>
							Open again
						</Button>
					}
				/>
			);
		}
		case "panel":
			return (
				<Empty
					icon="shield"
					title="That is neod itself"
					text="neod's own pages open as windows from the Dock, never inside the Browser."
				/>
			);
		case "refused":
			return (
				<Empty icon="alert-triangle" title="Not opened" text={view.message} />
			);
		default:
			return (
				<div className="br-start">
					<h2>Apps</h2>
					{services.length === 0 ? (
						<p className="muted">
							{loading
								? "Reading your apps…"
								: "No app is published on neod's gateway yet. Publish a stack or give a machine a web address."}
						</p>
					) : (
						<div className="br-apps">
							{services.map((service) => (
								<button
									key={service.routeId}
									type="button"
									className="br-app"
									onClick={() => onService(service)}
								>
									<AppIcon
										name={
											service.owner.kind === "machine" ? "monitor" : "layers"
										}
										url={service.iconUrl ?? undefined}
										size="lg"
									/>
									<b>{serviceTitleOf(service, services)}</b>
									<span className="mono">{new URL(service.origin).host}</span>
									{service.owner.kind === "stack" &&
									(service.ownerState === "stopped" ||
										service.ownerState === "partial") ? (
										<span className="muted">Not running</span>
									) : null}
								</button>
							))}
						</div>
					)}
					<p className="help">
						Addresses outside neod, such as a public website, open in a new
						browser tab.
					</p>
				</div>
			);
	}
}

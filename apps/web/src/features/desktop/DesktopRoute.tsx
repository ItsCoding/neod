import {
	panelOrigin as panelOriginOf,
	refusalMessage,
	zoneOf,
} from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { accessAppsOf, mayOpen } from "@/features/access/model";
import { AccessProvider, useAccess } from "@/features/access/useAccess";
import { ApprovalsHost } from "@/features/approvals/ApprovalsHost";
import { AuthGate } from "@/features/auth/AuthGate";
import { Splash } from "@/features/auth/AuthScreen";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { logOut } from "@/features/auth/logout";
import { useHeartbeat } from "@/features/auth/useHeartbeat";
import { DropListener } from "@/features/drop/DropListener";
import { useAttention } from "@/features/home/attention";
import {
	servicesKey,
	useGatewayNames,
	useServices,
} from "@/features/services/queries";
import { useRefreshIcon } from "@/features/services/RefreshIcon";
import { HostPowerWatch } from "@/features/settings/power/HostPowerWatch";
import { searchablePages } from "@/features/settings/sections";
import { TakeoverToast } from "@/features/terminal/TakeoverToast";
import { TerminalWindowsKeeper } from "@/features/terminal/TerminalWindowsKeeper";
import { TOUCH_QUERY, useMediaQuery, usePhoneDevice } from "@/lib/hooks";
import { type FeatureId, trpcClient } from "@/lib/trpc";
import { matchPage } from "@/pages";
import { useCustomApps, useSources } from "./apps-api";
import { appsFor, BUILTIN_APPS } from "./builtin-apps";
import { useController } from "./context";
import { DesktopShell } from "./DesktopShell";
import { MenuBarList } from "./MenuBarList";
import { useDesktopPrefs } from "./prefs-api";
import type { DesktopController } from "./store";
import { useStatusItems } from "./useStatusItems";

/** The phone shell is its own chunk: a desktop never loads it. */
const PhoneShell = lazy(() => import("@/features/native/PhoneShell"));

/** What the address the page was loaded at asks the shell to do (native UI spec 4.3 after the removal of the classic layout). */
export type EntryTarget = {
	/** A page (or `svc:<routeId>`) to open; null: the owner's start app. */
	open: string | null;
	/** The path is no page of neo: the shell starts as for `/` and says so. */
	gone: boolean;
};

/**
 * `/` and `/desktop` start the start app, `/desktop?open=<href>` opens that page (or `svc:<routeId>`), every page address opens
 * its page. Anything else is a page that does not exist.
 */
export function entryTarget(location: {
	pathname: string;
	href: string;
	search: unknown;
}): EntryTarget {
	// `matchPage` ignores a trailing slash, so `/desktop/` is `/desktop` here too.
	const path = location.pathname.replace(/(.)\/+$/, "$1");
	if (path === "/" || path === "/desktop") {
		const { open } = (location.search ?? {}) as { open?: unknown };
		return {
			open: path === "/desktop" && typeof open === "string" ? open : null,
			gone: false,
		};
	}
	return matchPage(location.href)
		? { open: location.href, gone: false }
		: { open: null, gone: true };
}

/**
 * The card for an address the shell cannot open: no page of neo, or a page of an app this host has switched off. The shell is up
 * behind it, on the start app.
 */
function PageGone({
	title,
	text,
	onClose,
}: {
	title: string;
	text: string;
	onClose: () => void;
}) {
	return (
		<div className="shell-gone" role="alert">
			<Empty
				icon="monitor"
				title={title}
				text={text}
				actions={
					<Button variant="primary" onClick={onClose}>
						Close
					</Button>
				}
			/>
		</div>
	);
}

/** Hands the desktop's controller to the entry, which sits above the shell that creates it. Renders nothing. */
function ControllerTap({
	into,
}: {
	into: { current: DesktopController | null };
}) {
	const controller = useController();
	useEffect(() => {
		into.current = controller;
		return () => {
			into.current = null;
		};
	}, [into, controller]);
	return null;
}

function DesktopEntry({
	features,
	locked,
}: {
	features: readonly FeatureId[];
	/** The session ended and the lock screen covers the desktop: nothing is asked of the server meanwhile. */
	locked: boolean;
}) {
	const queryClient = useQueryClient();
	const router = useRouter();
	useHeartbeat(!locked);
	// The shell is chosen once per page load: swapping it when the width crosses 720 px (zoom, a half-screen window, docked devtools)
	// would unmount every window and lose what is open in them. The live query only decides whether to offer a reload.
	const livePhone = usePhoneDevice();
	const [phone] = useState(livePhone);
	// A touch device that crosses 720 px was turned (7-8" tablet, unfolded foldable): that is no reason to offer a switch.
	const touch = useMediaQuery(TOUCH_QUERY, false);
	const toast = useToast();
	// The desktop's windows may hold unsaved work: Reload asks their close guards first. The phone shell has none.
	const desktop = useRef<DesktopController | null>(null);
	useEffect(() => {
		if (livePhone === phone || touch) return;
		const hint = toast(
			`Reload to switch to the ${livePhone ? "phone" : "desktop"} layout`,
			{
				kind: "info",
				duration: 0,
				action: {
					label: "Reload",
					// A window may keep the page: the hint stays until the layout is right again.
					keep: true,
					onClick: () => {
						void (async () => {
							if (desktop.current && !(await desktop.current.confirmLeave()))
								return;
							window.location.reload();
						})();
					},
				},
			},
		);
		return () => hint.dismiss();
	}, [livePhone, phone, touch, toast]);
	// The apps of this host's features, minus the ones this network may not open (the Dock, the Drawer, the launcher and the phone's
	// dock all read this list). The server refuses their calls whatever is shown here.
	const access = useAccess();
	const featureApps = useMemo(() => appsFor(features), [features]);
	const apps = useMemo(
		() => featureApps.filter((app) => mayOpen(access?.levels, app.id)),
		[featureApps, access?.levels],
	);
	const [listed, setListed] = useState(false);
	const openList = useCallback(() => setListed(true), []);
	const status = useStatusItems(features, openList);
	// What needs the owner, as a badge on the Dock icon of the app it points into (the menu bar item has the whole list).
	const attention = useAttention();
	const settingsPages = useMemo(
		() =>
			apps.some((app) => app.id === "settings")
				? searchablePages(features).map(
						({ id, label, href, icon, sub, words }) => ({
							id,
							label,
							href,
							icon,
							sub,
							words,
						}),
					)
				: [],
		[apps, features],
	);
	const desktopOn = features.includes("desktop");
	const { prefs, save, isPending } = useDesktopPrefs(desktopOn);
	const services = useServices();
	const refreshIcon = useRefreshIcon();
	// The registry's other lists (spec 6): the owner's apps, detected links, and the gateway's names for reading addresses.
	const customApps = useCustomApps(desktopOn);
	const sources = useSources(desktopOn);
	const gateway = useGatewayNames();
	const names = gateway.data?.names ?? null;
	const urlBase = useMemo(
		() => ({
			zone: names ? zoneOf(names) : null,
			panelOrigins: names ? [panelOriginOf(names)] : [],
		}),
		[names],
	);
	// A deep link `?open=svc:<routeId>` may arrive before the list is loaded: ask the server for a fresh one.
	const resolveService = useCallback(
		async (routeId: string) =>
			(
				await queryClient.fetchQuery({
					queryKey: servicesKey,
					queryFn: () => trpcClient.desktop.services.list.query(),
					staleTime: 0,
				})
			).find((s) => s.routeId === routeId),
		[queryClient],
	);
	// The auth gate sees the signed-out state afterwards and sends us to /login. A log out the server did not confirm changes
	// nothing here (the session is still valid): the toast says so and offers to try again.
	const logout = useMutation({
		mutationFn: () => logOut(queryClient),
		onError: () => {
			toast("Could not log out", {
				kind: "error",
				sub: "The session is still open. Check the connection to the host and try again.",
				action: { label: "Try again", onClick: () => logout.mutate() },
			});
		},
	});

	// The address the page was loaded at is read once: what opens is decided then, and the address bar follows the app after it.
	const target = useRef<EntryTarget | null>(null);
	target.current ??= entryTarget(router.state.location);
	const [gone, setGone] = useState(target.current.gone);
	// A page of an app this host does not have (its feature is off): the page used to say so itself, now the shell does.
	// Or one this network may not open: the sentence the server would refuse it with.
	const [switchedOff] = useState<{
		title: string;
		text: string;
	} | null>(() => {
		const href = target.current?.open;
		const page = href ? matchPage(href)?.page : undefined;
		if (!page || apps.some((app) => app.id === page.app)) return null;
		const hidden = accessAppsOf(page.app).at(-1);
		if (
			hidden &&
			access?.network &&
			featureApps.some((app) => app.id === page.app)
		)
			return {
				title: refusalMessage(hidden, access.network, "hidden"),
				text: "neod opened the start app instead.",
			};
		const title = BUILTIN_APPS.find((app) => app.id === page.app)?.title;
		return title
			? {
					title: `${title} is switched off`,
					text: "This host does not have it. neod opened the start app instead.",
				}
			: null;
	});
	// Mirrors the page of the app in front into the address bar (`replace`: the shell has no history of its own, Q11). A reload or
	// a copied address comes back to the same screen. The shell is told nothing back: no re-open loop.
	const mirror = useCallback(
		(href: string) => {
			if (router.history.location.href !== href) router.history.replace(href);
		},
		[router],
	);
	// `/desktop?open=svc:<routeId>` names no page: once it has been read the address is cleaned, so a reload does not bring a
	// closed window back. A page in front replaces it again.
	useEffect(() => {
		if (
			router.state.location.pathname.replace(/(.)\/+$/, "$1") === "/desktop" &&
			target.current?.open
		)
			router.history.replace("/desktop");
	}, [router]);

	const takeover = (
		<>
			{features.includes("terminal") ? (
				<>
					<TakeoverToast />
					<TerminalWindowsKeeper />
				</>
			) : null}
			<DropListener />
			{/* Not over the signed-out cover: what is under it is shut. */}
			{locked ? null : <ApprovalsHost phone={phone} />}
		</>
	);
	const notice = gone ? (
		<PageGone
			title="This page does not exist."
			text="neod opened the start app instead."
			onClose={() => setGone(false)}
		/>
	) : null;
	// The shell is on the start app behind a toast that says why, on the phone as on the desktop: no sheet over the app (P-49).
	const told = useRef(false);
	useEffect(() => {
		if (!switchedOff || told.current) return;
		told.current = true;
		toast(switchedOff.title, { kind: "warn", sub: switchedOff.text });
	}, [switchedOff, toast]);
	// The start app needs the owner's choice, which the server keeps (`desktop` feature): it waits for the answer.
	const prefsKnown = !desktopOn || !isPending;
	if (phone) {
		return (
			<Suspense fallback={<Splash />}>
				<PhoneShell
					apps={apps}
					initialOpen={target.current.open}
					prefsKnown={prefsKnown}
					serverPrefs={prefs}
					onPrefsChange={desktopOn ? save : undefined}
					attention={attention}
					settingsPages={settingsPages}
					services={services.data}
					customApps={customApps.data}
					sources={sources.data}
					urlBase={urlBase}
					resolveService={
						features.includes("desktop.services") ? resolveService : undefined
					}
					onLocationChange={mirror}
					onLogout={() => logout.mutate()}
				>
					{takeover}
					{notice}
				</PhoneShell>
			</Suspense>
		);
	}
	return (
		<DesktopShell
			apps={apps}
			status={status}
			attention={attention}
			settingsPages={settingsPages}
			services={services.data}
			customApps={customApps.data}
			canAddApps={desktopOn}
			sources={sources.data}
			loaded={{
				services: services.isSuccess,
				sources: sources.isSuccess,
				custom: customApps.isSuccess,
			}}
			urlBase={urlBase}
			resolveService={
				features.includes("desktop.services") ? resolveService : undefined
			}
			initialOpen={target.current.open}
			prefsKnown={prefsKnown}
			serverPrefs={prefs}
			onPrefsChange={desktopOn ? save : undefined}
			onLocationChange={mirror}
			onLogout={() => logout.mutate()}
			onRefreshIcon={
				features.includes("desktop.services")
					? (routeId) => void refreshIcon(routeId)
					: undefined
			}
		>
			<ControllerTap into={desktop} />
			{takeover}
			{notice}
			{listed ? <MenuBarList onClose={() => setListed(false)} /> : null}
		</DesktopShell>
	);
}

/**
 * The chunk of the start app (every built-in app is the same `RouterWindow` chunk) loads while the three first reads are on the
 * wire, in an idle moment so it does not compete with the first paint, instead of after the shell has asked for it.
 */
function useIdlePreload() {
	useEffect(() => {
		if (import.meta.env.MODE === "test") return;
		const load = () => {
			void import("./RouterWindow").catch(() => undefined);
		};
		if (typeof requestIdleCallback === "function") {
			const id = requestIdleCallback(load, { timeout: 2000 });
			return () => cancelIdleCallback(id);
		}
		const id = setTimeout(load, 200);
		return () => clearTimeout(id);
	}, []);
}

/**
 * The layout of every page address (native UI spec 4.3): the shared auth gate, the confirm dialog and the shell.
 * The page components are not rendered by the router: the shell opens the app of the address and keeps the address bar on it.
 */
export function DesktopRoute() {
	useIdlePreload();
	return (
		<AuthGate>
			{(features, { locked }) => (
				<ConfirmProvider>
					<AccessProvider>
						<DesktopEntry features={features} locked={locked} />
						<HostPowerWatch />
					</AccessProvider>
				</ConfirmProvider>
			)}
		</AuthGate>
	);
}

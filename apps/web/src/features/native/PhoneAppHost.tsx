/**
 * One app of the phone shell (native UI spec 6): a page app runs its own memory-history router (its screen stack), the
 * Browser renders its component, and a web app (VS Code included) shows its `ServiceWindow` full screen. All of them sit
 * inside an `AppFrame`, so pages ask `useWideLayout()` / `useAppHost()` as they do in a desktop window.
 */
import { RouterProvider, useRouter } from "@tanstack/react-router";
import {
	type MouseEvent,
	type ReactNode,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { GoOverrideContext } from "@/components/shell/nav";
import { Skeleton } from "@/components/ui/empty";
import { GoneApp } from "@/features/access/GoneApp";
import { lazyApp } from "@/features/desktop/lazy";
import { linkClickTarget } from "@/features/desktop/link-catcher";
import type { AppDef } from "@/features/desktop/registry";
import ServiceWindow from "@/features/desktop/ServiceWindow";
import { createWindowRouter } from "@/features/desktop/window-router";
import { useServices } from "@/features/services/queries";
import { serviceTitleOf } from "@/features/services/titles";
import type { Leaving } from "@/lib/window";
import { AppFrame } from "./AppFrame";
import { type AppHost, type AppId, useImmersive } from "./app-host";
import { useLeaveQuestion } from "./leave-question";
import { appKeyOf, parentHref } from "./nav-model";
import { PhoneChrome } from "./PhoneChrome";
import {
	PhoneAppContext,
	type PhoneAppValue,
	usePhoneApp,
} from "./phone-app-context";
import { ScreenChromeProvider } from "./ScreenChrome";

export type PhoneAppHostProps = {
	app: AppId;
	/** Where the app is: its router starts here, and follows when the shell moves it (a link from another app). */
	href: string;
	/** In front: false keeps the app mounted but hidden, and its streams pause (`useWindowVisible`). */
	visible: boolean;
	/** The app's router settled at this href. */
	onNavigated(href: string): void;
	/** A link into another app: the shell brings that app forward at the href. */
	openOther(href: string): void;
	/** Component apps (the Browser): where their content comes from. */
	def?: AppDef | undefined;
	/** A web app's back button. */
	onBack?(): void;
	onImmersive?(on: boolean): void;
	onBadge?(count: number | null): void;
	/** The app has (or no longer has) work that unmounting it would lose; `blocks`: leaving the screen would lose it too. */
	onKeep?(on: boolean, blocks: boolean): void;
};

const noop = () => {};

const phoneKeyOf = (href: string) => appKeyOf(href, "phone");

/** The host a page sees on the phone; `back` goes up to the parent screen (REPLACE: no history stepping). */
function usePhoneHost(back: () => void): Omit<AppHost, "wide" | "app"> {
	const ctx = usePhoneApp();
	const visible = ctx?.visible ?? true;
	const setImmersive = ctx?.setImmersive ?? noop;
	const setBadge = ctx?.setBadge ?? noop;
	return useMemo(
		() => ({ kind: "phone", visible, setImmersive, setBadge, back }),
		[visible, setImmersive, setBadge, back],
	);
}

/** Wraps every page of a page app: the screen chrome and the app frame. It sits inside the app's router. */
function PhoneFrame({ children }: { children: ReactNode }) {
	const ctx = usePhoneApp();
	const router = useRouter();
	const back = useCallback(() => {
		const up = parentHref(router.state.location.href);
		if (up) router.history.replace(up);
	}, [router]);
	const host = usePhoneHost(back);
	if (!ctx) return <>{children}</>;
	return (
		<ScreenChromeProvider>
			<AppFrame app={ctx.app} host={host}>
				<PhoneChrome>{children}</PhoneChrome>
			</AppFrame>
		</ScreenChromeProvider>
	);
}

function PageApp({
	href,
	onNavigated,
	openOther,
	losing,
}: Pick<PhoneAppHostProps, "href" | "onNavigated" | "openOther"> & {
	/** The screen holds work that leaving it would lose. */
	losing(): boolean;
}) {
	const openRef = useRef(openOther);
	openRef.current = openOther;
	// Kept: the shell may have asked for another address (a link from another app) and has to hear where the app still is.
	const { stay, question } = useLeaveQuestion(losing, () =>
		onNavigatedRef.current(router.state.location.href),
	);
	const [handle] = useState(() =>
		createWindowRouter(
			href,
			{
				open: (next) => {
					openRef.current(next);
					return true;
				},
			},
			{ keyOf: phoneKeyOf, frame: PhoneFrame, stay },
		),
	);
	const { router } = handle;

	useEffect(() => {
		handle.block();
		return () => handle.release();
	}, [handle]);

	// What this app reported last: a change of `href` that equals it came from the router itself.
	const reported = useRef<string | null>(null);
	const onNavigatedRef = useRef(onNavigated);
	onNavigatedRef.current = onNavigated;
	useEffect(() => {
		const settle = () => {
			const next = router.state.location.href;
			if (reported.current === next) return;
			reported.current = next;
			onNavigatedRef.current(next);
		};
		settle();
		return router.subscribe("onResolved", settle);
	}, [router]);

	// The shell moved the app to another screen (a link from another app, the dock's tap on the front app).
	useEffect(() => {
		if (href === reported.current) return;
		if (href !== router.state.location.href) router.history.push(href);
	}, [href, router]);

	const onClick = (event: MouseEvent<HTMLDivElement>) => {
		const target = linkClickTarget(event, window.location.origin);
		if (target === null) return;
		event.preventDefault();
		router.history.push(target);
	};

	return (
		<GoOverrideContext.Provider value={null}>
			{/* Runs after the handlers of the links themselves: only clicks nobody handled are caught. */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the click is on links inside; they have their own keyboard handling */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a transparent wrapper that only observes clicks */}
			<div className="nx-router" onClick={onClick}>
				<RouterProvider router={router} />
			</div>
			{question}
		</GoOverrideContext.Provider>
	);
}

/** An app that is a component, not a router (the Browser). */
function ComponentApp({ app, def }: { app: AppId; def: AppDef | undefined }) {
	const host = usePhoneHost(noop);
	if (!def) return <GoneApp app={app} className="nx-gone" />;
	const Content = lazyApp(def);
	return (
		<ScreenChromeProvider>
			<AppFrame app={app} host={host}>
				<div className="nx-scroll">
					<Suspense fallback={<Skeleton lines={3} />}>
						<Content app={def.id} id={`phone:${app}`} href={null} svc={null} />
					</Suspense>
				</div>
			</AppFrame>
		</ScreenChromeProvider>
	);
}

function Immersive() {
	useImmersive(true);
	return null;
}

/** A web app (or VS Code): immersive, a top bar with the way back, the app's own address strip and its frame. */
function WebApp({
	app,
	routeId,
	onBack,
}: {
	app: AppId;
	routeId: string;
	onBack?: (() => void) | undefined;
}) {
	const host = usePhoneHost(onBack ?? noop);
	const services = useServices();
	const service = services.data?.find((s) => s.routeId === routeId);
	const title = service
		? serviceTitleOf(service, services.data ?? [])
		: "Web app";
	return (
		<AppFrame app={app} host={host}>
			<Immersive />
			<div className="nx-web">
				<div className="nx-web-bar">
					<button
						type="button"
						className="nx-web-back"
						aria-label="Back"
						onClick={onBack}
					>
						<Icon name="chevron-left" />
					</button>
					<span className="nx-web-title">{title}</span>
				</div>
				<ServiceWindow svc={routeId} />
			</div>
		</AppFrame>
	);
}

export function PhoneAppHost({
	app,
	href,
	visible,
	onNavigated,
	openOther,
	def,
	onBack,
	onImmersive,
	onBadge,
	onKeep,
}: PhoneAppHostProps) {
	// The shell hears about it (the dock goes away); this app's own chrome reads it here. The callbacks stay the same
	// functions for the life of the app, so a screen's `useImmersive` effect does not run again at every render.
	const [immersive, setImmersiveState] = useState(false);
	const onImmersiveRef = useRef(onImmersive);
	onImmersiveRef.current = onImmersive;
	const onBadgeRef = useRef(onBadge);
	onBadgeRef.current = onBadge;
	const setImmersive = useCallback((on: boolean) => {
		setImmersiveState(on);
		onImmersiveRef.current?.(on);
	}, []);
	const setBadge = useCallback(
		(count: number | null) => onBadgeRef.current?.(count),
		[],
	);
	// Several pages of an app may hold it at once: the shell hears of what they add up to.
	const onKeepRef = useRef(onKeep);
	onKeepRef.current = onKeep;
	const holds = useRef(0);
	const losing = useRef(0);
	const keepMounted = useCallback((leaving: Leaving) => {
		const count = (by: 1 | -1) => {
			holds.current += by;
			if (leaving === "loses") losing.current += by;
			onKeepRef.current?.(holds.current > 0, losing.current > 0);
		};
		count(1);
		return () => count(-1);
	}, []);
	const value = useMemo<PhoneAppValue>(
		() => ({ app, visible, immersive, setImmersive, setBadge, keepMounted }),
		[app, visible, immersive, setImmersive, setBadge, keepMounted],
	);
	const routeId = app.startsWith("svc:") ? app.slice(4) : null;
	return (
		<PhoneAppContext.Provider value={value}>
			<div
				className="nx-phone-app"
				data-phone-app={app}
				hidden={!visible}
				// A hidden app keeps its state but takes no part in the page: no focus, no reading.
				inert={!visible}
			>
				{routeId !== null ? (
					<WebApp app={app} routeId={routeId} onBack={onBack} />
				) : def && !def.launchHref ? (
					<ComponentApp app={app} def={def} />
				) : (
					<PageApp
						href={href}
						onNavigated={onNavigated}
						openOther={openOther}
						losing={() => losing.current > 0}
					/>
				)}
			</div>
		</PhoneAppContext.Provider>
	);
}

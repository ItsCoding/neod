import { useRouter, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useCallback, useMemo } from "react";
import { useGo } from "@/components/shell/nav";
import { AppFrame } from "@/features/native/AppFrame";
import { AppSidebar } from "@/features/native/AppSidebar";
import type { AppHost, AppId } from "@/features/native/app-host";
import { type AppNav, hasSidebar, navOf } from "@/features/native/app-navs";
import { parentHref } from "@/features/native/nav-model";
import {
	type SidebarSection,
	sidebarShown,
} from "@/features/native/sidebar-model";
import { useFeatures } from "@/lib/features";
import { useWindow, useWindowVisible } from "@/lib/window";
import { useController } from "./context";
import { useStoreSelector } from "./store";

/** The window's border, which its measured frame does not include. */
export const WINDOW_BORDER = 2;

/** Live sections of apps that have none: a stable hook with nothing to say. */
const noSections = (): SidebarSection[] => [];
const noCounts = (): Readonly<Record<string, number>> => ({});

/** The sidebar of a native app: its root sections first, then the app's own live sections. */
function WindowSidebar({ nav }: { nav: AppNav }) {
	const go = useGo();
	const features = useFeatures();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const useLive = nav.useSidebar ?? noSections;
	const live = useLive();
	const counts = (nav.useCounts ?? noCounts)();
	if (nav.Sidebar) return <nav.Sidebar />;
	const roots = (nav.useRoots ?? (() => nav.roots))().filter(
		(r) => !r.feature || features?.includes(r.feature),
	);
	const sections: SidebarSection[] = [
		{
			id: "roots",
			items: roots.map((r) => ({
				id: r.id,
				label: r.label,
				href: r.href,
				icon: r.icon,
				count: counts[r.id] ?? r.count,
			})),
		},
		...live,
	];
	return (
		<AppSidebar
			app={nav.app}
			sections={sections}
			pathname={pathname}
			onNavigate={go}
		/>
	);
}

/**
 * The app frame of one window (spec 5): measures the window's content, tells the pages whether it is wide, gives them the
 * AppHost (immersive, badge, back up) and draws the app's sidebar when the window's state says so. It sits inside the
 * window's router, so the sidebar sees the location. Outside a window (a bare router in a test) it is transparent.
 */
export function WindowAppFrame({ children }: { children: ReactNode }) {
	const api = useWindow();
	if (!api) return <>{children}</>;
	return <FrameOf id={api.id}>{children}</FrameOf>;
}

function FrameOf({ id, children }: { id: string; children: ReactNode }) {
	const { store } = useController();
	const win = useStoreSelector(store, (s) => s.windows[id]);
	const visible = useWindowVisible();
	const router = useRouter();

	const setImmersive = useCallback(
		(on: boolean) =>
			store.dispatch({ type: "setChromeless", id, chromeless: on }),
		[store, id],
	);
	const setBadge = useCallback(
		(badge: number | null) => store.dispatch({ type: "setBadge", id, badge }),
		[store, id],
	);
	const back = useCallback(() => {
		const up = parentHref(router.state.location.href);
		if (up) router.history.replace(up);
	}, [router]);
	const host = useMemo<Omit<AppHost, "wide" | "app">>(
		() => ({ kind: "window", visible, setImmersive, setBadge, back }),
		[visible, setImmersive, setBadge, back],
	);

	if (!win) return <>{children}</>;
	const nav = navOf(win.app);
	const open = sidebarShown({
		hasSidebar: hasSidebar(nav),
		pref: win.sidebar,
		frameWidth: win.bounds.w - WINDOW_BORDER,
	});
	const app: AppId = win.svc ? `svc:${win.svc}` : (win.app as AppId);
	return (
		<AppFrame
			app={app}
			host={host}
			sidebarId={`nx-side-${id}`}
			sidebarResize={
				nav?.resizableSidebar
					? { storageKey: `neo.sidebar-width.${win.app}` }
					: undefined
			}
			sidebar={open && nav ? <WindowSidebar nav={nav} /> : undefined}
		>
			{children}
		</AppFrame>
	);
}

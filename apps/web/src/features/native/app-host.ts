/**
 * What a page may ask of the app it runs in, in a desktop window or as a full-screen app on the phone (native UI spec 7.1).
 * Null in the classic layout and in plain component tests, so every helper falls back to what the page did before.
 */
import { createContext, useContext, useEffect } from "react";
import { useIsDesktop } from "@/lib/hooks";
import type { BuiltinAppId } from "@/page-def";

/** Web apps (VS Code included) are `svc:<routeId>` apps. */
export type AppId = BuiltinAppId | "browser" | `svc:${string}`;

export type AppHost = {
	kind: "window" | "phone";
	app: AppId;
	/** The app frame is 640 px or wider. */
	wide: boolean;
	/**
	 * The frame has reported its own width (`wide` is no longer the viewport's guess). Absent outside an `AppFrame`; a frame
	 * that cannot measure (no ResizeObserver) says true. A page that redirects by `wide` waits for it.
	 */
	measured?: boolean;
	/** On screen: the window is not minimized and the tab is visible; on the phone, the app is in front. */
	visible: boolean;
	/** Desktop: hides the title bar (Fill window); phone: hides the nav bar and the dock. */
	setImmersive(on: boolean): void;
	setBadge(count: number | null): void;
	/** Up to the parent screen (REPLACE: no history stepping); a no-op on a root. */
	back(): void;
};

export const AppHostContext = createContext<AppHost | null>(null);

/** The host of the page, or null in the classic layout and in plain component tests. */
export function useAppHost(): AppHost | null {
	return useContext(AppHostContext);
}

/**
 * Whether a page lays itself out wide (cards vs table, columns, split panes): the app frame's width inside a frame, the
 * viewport outside one (component tests, the classic layout).
 */
export function useWideLayout(): boolean {
	const host = useContext(AppHostContext);
	const viewport = useIsDesktop();
	return host ? host.wide : viewport;
}

/** Immersive while mounted and `on`: the window's title bar or the phone's navigation bar and dock go away. */
export function useImmersive(on: boolean): void {
	const setImmersive = useContext(AppHostContext)?.setImmersive;
	useEffect(() => {
		if (!on || !setImmersive) return;
		setImmersive(true);
		return () => setImmersive(false);
	}, [on, setImmersive]);
}

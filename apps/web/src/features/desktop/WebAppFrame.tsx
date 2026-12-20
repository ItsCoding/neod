import { type ReactNode, useMemo } from "react";
import { AppFrame } from "@/features/native/AppFrame";
import {
	type AppHost,
	type AppId,
	useAppHost,
} from "@/features/native/app-host";
import { useWindow, useWindowVisible } from "@/lib/window";

const noop = () => {};

/**
 * The app frame of a window that is not a page router: the Browser and the window of a web app (native UI 9.11). It is the
 * same `AppHost` every native app has (`svc:<routeId>` or `browser` for its id), so what a page asks of its app (immersive,
 * badge) goes to this window and `data-app-frame` names the app. Already inside a frame (the phone's app screen), or outside
 * a window (a component test), there is nothing to add.
 */
export function WebAppFrame({
	app,
	children,
}: {
	app: AppId;
	children: ReactNode;
}) {
	const outer = useAppHost();
	const win = useWindow();
	const visible = useWindowVisible();
	const setImmersive = win?.setChromeless ?? noop;
	const setBadge = win?.setBadge ?? noop;
	const host = useMemo<Omit<AppHost, "wide" | "app">>(
		() => ({ kind: "window", visible, setImmersive, setBadge, back: noop }),
		[visible, setImmersive, setBadge],
	);
	if (outer || !win) return <>{children}</>;
	return (
		<AppFrame app={app} host={host}>
			{children}
		</AppFrame>
	);
}

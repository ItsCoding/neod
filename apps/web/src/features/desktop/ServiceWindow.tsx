import { type ReactNode, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useServices } from "@/features/services/queries";
import { serviceTitleOf } from "@/features/services/titles";
import { useWindow, useWindowVisible } from "@/lib/window";
import type { WindowContentProps } from "./registry";
import { useServicePath } from "./service-path";
import { openServiceInTab } from "./service-tab";
import { useVsCodeWindow } from "./VsCodeWindow";
import { WebAppFrame } from "./WebAppFrame";
import { WebView } from "./WebView";

const UNLOAD_KEY = "neo-desktop-unload:";

/** The per-app "unload when minimized" choice (spec 4): an app that costs too much while hidden. */
function readUnload(routeId: string): boolean {
	try {
		return localStorage.getItem(UNLOAD_KEY + routeId) === "1";
	} catch {
		return false;
	}
}

function writeUnload(routeId: string, on: boolean) {
	try {
		if (on) localStorage.setItem(UNLOAD_KEY + routeId, "1");
		else localStorage.removeItem(UNLOAD_KEY + routeId);
	} catch {
		// no storage: the choice lasts for this window only
	}
}

/** The window of a web app is an app of its own: `svc:<routeId>` (see `WebAppFrame`). */
function WindowHostFrame({
	routeId,
	children,
}: {
	routeId: string;
	children: ReactNode;
}) {
	return <WebAppFrame app={`svc:${routeId}`}>{children}</WebAppFrame>;
}

/**
 * A service window (spec 5.6): the app's real origin as a read-only address strip, so a phishing form inside the frame
 * cannot pass as neo, Reload, "Open in new tab" and the unload option, above a `WebView`. The desktop never asks for a
 * password in here; re-auth is always the panel's own dialog.
 */
export default function ServiceWindow({
	svc,
	panelOrigin,
}: Partial<WindowContentProps> & {
	/** The panel's origin; the browser's own by default (tests). */
	panelOrigin?: string;
}) {
	const win = useWindow();
	const visible = useWindowVisible();
	const services = useServices();
	const service = services.data?.find((s) => s.routeId === svc);
	// "Open in VS Code" opens the app at a folder of the terminal session; other apps start at their start page.
	const path = useServicePath(svc ?? null);
	const [reload, setReload] = useState(0);
	const [unload, setUnload] = useState(() => (svc ? readUnload(svc) : false));
	// The VS Code app: a lease on its server and a question before the window closes, once the editor has loaded.
	const [loads, setLoads] = useState(0);
	const closeDialog = useVsCodeWindow(service, loads);
	const title = service
		? serviceTitleOf(service, services.data ?? [])
		: undefined;
	const setTitle = win?.setTitle;
	useEffect(() => {
		if (title) setTitle?.(title);
	}, [title, setTitle]);

	if (!svc) return <p className="muted wm-gone">This window has no app.</p>;
	if (services.isPending)
		return (
			<WindowHostFrame routeId={svc}>
				<div className="wv-wait">
					<Skeleton lines={2} />
				</div>
			</WindowHostFrame>
		);
	if (!service)
		return (
			<WindowHostFrame routeId={svc}>
				<Empty
					icon="globe"
					title="This app is gone"
					text={
						services.isError
							? "neod could not read the list of apps. Check Settings, Names & DNS."
							: "Its address was removed, or it is not published any more."
					}
					actions={
						<Button onClick={() => win?.close()} variant="primary">
							Close window
						</Button>
					}
				/>
			</WindowHostFrame>
		);

	const host = new URL(service.origin).host;
	return (
		<WindowHostFrame routeId={svc}>
			<div className="wv-win">
				<div className="wv-bar">
					<Icon name="lock" size="sm" />
					<output className="wv-host mono" aria-label="Address of the app">
						{host}
					</output>
					{service.auth === "none" ? null : (
						<span
							className="wv-tag"
							title={
								service.auth === "login"
									? "Opens after a sign-in with neod, also outside the desktop"
									: "Only reachable through the neod desktop"
							}
						>
							{service.auth === "login" ? "Sign-in" : "Desktop only"}
						</span>
					)}
					<span className="grow" />
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="refresh"
						aria-label="Reload"
						onClick={() => setReload((n) => n + 1)}
					/>
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="external-link"
						aria-label="Open in new tab"
						onClick={() => void openServiceInTab(service, path).catch(() => {})}
					/>
					<Button
						size="sm"
						variant="ghost"
						iconOnly
						icon="pause"
						aria-label="Unload when minimized"
						aria-pressed={unload}
						title="Unload when minimized"
						onClick={() => {
							writeUnload(service.routeId, !unload);
							setUnload(!unload);
						}}
					/>
				</div>
				<WebView
					service={service}
					path={path}
					panelOrigin={panelOrigin}
					reloadKey={reload}
					unloaded={unload && !visible}
					onState={(state) => {
						if (state.kind === "ready") setLoads((n) => n + 1);
					}}
				/>
				{closeDialog}
			</div>
		</WindowHostFrame>
	);
}

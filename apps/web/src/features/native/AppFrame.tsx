import {
	type ReactNode,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { ViewOnlyBanner } from "@/features/access/ViewOnlyBanner";
import { useIsDesktop } from "@/lib/hooks";
import { type AppHost, AppHostContext, type AppId } from "./app-host";
import { COMPACT_BELOW } from "./layout";
import { ResizableSide, type SidebarResize } from "./sidebar-resize";
import "./native.css";

export type AppFrameProps = {
	app: AppId;
	host: Omit<AppHost, "wide" | "app" | "measured">;
	/** The sidebar column; drawn only while the frame is wide (the caller decides whether it is open). */
	sidebar?: ReactNode;
	/** The id of the sidebar column (the title bar's toggle names it in `aria-controls`). */
	sidebarId?: string;
	/** Opt in: the sidebar gets a drag handle and its width is remembered under this key (see `ResizableSide`). */
	sidebarResize?: SidebarResize;
	children: ReactNode;
};

/**
 * The box one app lives in, in a window or on the phone: it measures its own width and tells the page (`useWideLayout`),
 * and it is the CSS container `app` the feature stylesheets query. Until it has a width (no layout yet, no
 * ResizeObserver) it follows the viewport, as pages did before.
 */
export function AppFrame({
	app,
	host,
	sidebar,
	sidebarId,
	sidebarResize,
	children,
}: AppFrameProps) {
	const ref = useRef<HTMLDivElement | null>(null);
	const [width, setWidth] = useState<number | null>(null);
	const viewportWide = useIsDesktop();

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			const next = entries.at(-1)?.contentRect.width ?? 0;
			// A hidden frame (a minimized window) measures 0: keep what it had.
			if (next > 0) setWidth(next);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const wide = width === null ? viewportWide : width >= COMPACT_BELOW;
	// Without a ResizeObserver nothing will ever report: the viewport's answer is all there is.
	const measured = width !== null || typeof ResizeObserver === "undefined";
	const { kind, visible, setImmersive, setBadge, back } = host;
	const value = useMemo<AppHost>(
		() => ({
			kind,
			app,
			wide,
			measured,
			visible,
			setImmersive,
			setBadge,
			back,
		}),
		[kind, app, wide, measured, visible, setImmersive, setBadge, back],
	);

	return (
		<AppHostContext.Provider value={value}>
			<div
				ref={ref}
				className="nx-frame"
				data-app-frame={app}
				data-layout={wide ? "wide" : "compact"}
			>
				{wide && sidebar ? (
					sidebarResize ? (
						<ResizableSide
							id={sidebarId}
							storageKey={sidebarResize.storageKey}
							frameWidth={width}
						>
							{sidebar}
						</ResizableSide>
					) : (
						<div className="nx-side" id={sidebarId}>
							{sidebar}
						</div>
					)
				) : null}
				<div className="nx-main">
					<ViewOnlyBanner app={app} />
					{children}
				</div>
			</div>
		</AppHostContext.Provider>
	);
}

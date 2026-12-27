import { useRouterState } from "@tanstack/react-router";
import { type ReactNode, useRef } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { findApp } from "@/features/desktop/registry";
import { isUnencryptedRemote } from "@/lib/connection";
import { useFeatures } from "@/lib/features";
import { titleOf } from "@/pages";
import { useAppHost } from "./app-host";
import { navOf } from "./app-navs";
import { barTitle } from "./bar-title";
import { LargeTitle, useLargeTitleScrolledAway } from "./LargeTitle";
import { NavBar } from "./NavBar";
import { parentHref } from "./nav-model";
import { PillTabs } from "./PillTabs";
import { usePhoneApp } from "./phone-app-context";
import { runScreenAction, useScreenState } from "./ScreenChrome";

const noCounts = (): Readonly<Record<string, number>> => ({});
const noDots = (): Readonly<Record<string, boolean>> => ({});

/**
 * What surrounds a screen on the phone (native UI spec 6): the navigation bar, and on a root the large title and the
 * root sections as pills. The screen says what to show through `useScreen`; a page that does not (yet) keeps its own
 * header, and gets the bar with the title of its row. It sits inside the app's router and frame.
 */
export function PhoneChrome({ children }: { children: ReactNode }) {
	const host = useAppHost();
	const go = useGo();
	const features = useFeatures();
	const href = useRouterState({ select: (s) => s.location.href });
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const state = useScreenState();
	const largeRef = useRef<HTMLDivElement | null>(null);

	const up = parentHref(href);
	const options = state?.options;
	// A screen opened inside a page brings its own way back, and is then no root.
	const own = options?.back;
	const root = up === null && !own;
	const title = options?.title ?? titleOf(href) ?? "";
	// A root shows its large title once its screen declared one; the bar then shows the title when the large one scrolls away.
	const large = root && options !== undefined;
	const scrolledAway = useLargeTitleScrolledAway(largeRef, large);
	const appTitle = findApp(BUILTIN_APPS, host?.app ?? "")?.title ?? "";
	const nav = host ? navOf(host.app) : undefined;
	const counts = (nav?.useCounts ?? noCounts)();
	const dots = (nav?.useDots ?? noDots)();
	const roots = (nav?.useRoots ?? (() => nav?.roots ?? []))();
	const tabs =
		nav?.native && root
			? roots
					.filter((r) => !r.feature || features?.includes(r.feature))
					.map((r) => ({
						...r,
						icon: nav.plainPills ? undefined : r.icon,
						count: nav.plainPills ? undefined : (counts[r.id] ?? r.count),
						dot: dots[r.id],
					}))
			: [];

	// An immersive screen (a terminal session, the console, a web page) has its own top bar: no bar and no banner here.
	const immersive = usePhoneApp()?.immersive ?? false;

	return (
		<div className="nx-screen">
			{immersive ? null : (
				<>
					<NavBar
						backLabel={
							own?.label ?? (up === null ? null : (titleOf(up) ?? "Back"))
						}
						onBack={() => (own ? state?.back() : host?.back())}
						title={barTitle({
							screen: title,
							app: appTitle,
							largeShown: large && !scrolledAway,
						})}
						titleVisible
						actions={options?.actions ?? []}
						onAction={(action) => {
							if (state) runScreenAction(state, action);
							else if (action.href !== undefined) go(action.href);
						}}
					/>
					{isUnencryptedRemote() ? (
						<div className="nx-banner">
							<Banner kind="warn">
								This connection is not encrypted. Use the HTTPS address or
								Tailscale.
							</Banner>
						</div>
					) : null}
				</>
			)}
			<div className="nx-scroll">
				{large ? (
					<LargeTitle
						title={title}
						subtitle={options?.subtitle}
						titleRef={largeRef}
					/>
				) : null}
				{tabs.length > 0 ? (
					<PillTabs
						label={`${appTitle || "App"} sections`}
						tabs={tabs}
						pathname={pathname}
						onNavigate={go}
					/>
				) : null}
				{children}
			</div>
		</div>
	);
}

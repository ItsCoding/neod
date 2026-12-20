import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { PageHeader } from "@/components/ui/page-header";
import { useAppHost } from "@/features/native/app-host";
import { RootTabs } from "@/features/native/RootTabs";
import { useScreen } from "@/features/native/ScreenChrome";
import { useFeatures } from "@/lib/features";
import { networkNav } from "./app-nav";
import { prefetchNetworkMap } from "./queries";
import "./network.css";

export type NetworkSectionId =
	"overview" | "devices" | "traffic" | "connectivity" | "speed" | "automation";

const SECTION_SUBTITLE: Record<NetworkSectionId, string> = {
	overview: "The state of the network at a glance",
	devices: "What is on the network",
	traffic: "Who talks to whom, live and over time",
	connectivity:
		"Whether the internet, the router, the tunnel and the NAS answer",
	speed: "How fast the internet is, measured on a schedule",
	automation: "What neod checks and when it measures",
};

/**
 * The frame of every Network page. Inside the native shell the title bar (desktop) or navigation bar (phone) carries the title and
 * the sidebar or pill tabs carry the sections; a window too narrow for its sidebar, and the classic layout, get the section tabs
 * here. Outside the shell the page keeps its own header.
 */
export function NetworkPage({
	current,
	header,
	children,
}: {
	current: NetworkSectionId;
	/** A page header of the page's own (a device's name with the way back) instead of the section's. */
	header?: ReactNode;
	children: ReactNode;
}) {
	const host = useAppHost();
	const features = useFeatures();
	// The map and its positions are read as soon as any Network page opens, so the Overview paints at once.
	const queryClient = useQueryClient();
	useEffect(() => prefetchNetworkMap(queryClient), [queryClient]);
	const roots = networkNav.roots.filter(
		(r) => !r.feature || features?.includes(r.feature),
	);
	const label = roots.find((r) => r.id === current)?.label ?? "Network";
	const subtitle = SECTION_SUBTITLE[current];
	useScreen(
		host
			? { title: host.kind === "window" ? "Network" : label, subtitle }
			: null,
	);
	const ownTabs = host === null || (host.kind === "window" && !host.wide);
	return (
		<div className="net" data-section={current}>
			{header ??
				(host?.kind === "phone" ? null : (
					<PageHeader title={label} subtitle={subtitle} />
				))}
			{ownTabs ? <RootTabs nav={networkNav} current={current} /> : null}
			<div className="net-body">{children}</div>
		</div>
	);
}

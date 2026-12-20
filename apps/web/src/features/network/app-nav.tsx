import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import {
	deviceHref,
	rowsOf,
	SEGMENT_LABEL,
	SEGMENTS,
	segmentCounts,
	wakeSub,
} from "./devices-model";
import { useLanTopology } from "./queries";

/**
 * The sections below the roots: the three segments of the network with their device counts (each opens Devices narrowed to it)
 * and the pinned devices under WAKE. Nothing while the list is loading or cannot be read.
 */
function useNetworkSidebar(): SidebarSection[] {
	const { data, isError } = useLanTopology();
	// The header stays while the list loads or cannot be read (rule 7); the pinned devices only show once there are some.
	if (!data) {
		return [
			{
				id: "segments",
				title: "Segments",
				items: [],
				loading: !isError,
				empty: "Could not read the network",
			},
		];
	}
	const counts = segmentCounts(rowsOf(data));
	const gateway = data.gateway
		? data.devices.find((d) => d.isGateway || d.mac === data.gateway?.mac)
		: undefined;
	const dot = {
		// the LAN is green while the router answers; without a known router it shows no verdict
		lan: gateway ? (gateway.online ? "running" : "error") : "neutral",
		neo: "running",
		tailnet: data.tailnet.length > 0 ? "running" : "neutral",
	} as const;
	const pinned = data.devices
		.filter((d) => d.pinned)
		.sort((a, b) => a.displayName.localeCompare(b.displayName));
	return [
		{
			id: "segments",
			title: "Segments",
			items: SEGMENTS.map((s) => ({
				id: `segment:${s}`,
				label: SEGMENT_LABEL[s],
				href: `/network/devices?segment=${s}`,
				icon: "network" as const,
				count: counts[s],
				dot: dot[s],
			})),
		},
		...(pinned.length > 0
			? [
					{
						id: "wake",
						title: "Wake",
						items: pinned.map((d) => ({
							id: `device:${d.mac}`,
							label: d.displayName,
							href: deviceHref(d.mac),
							icon: "power" as const,
							dot: d.online ? ("running" as const) : ("stopped" as const),
							sub: wakeSub(d),
						})),
					},
				]
			: []),
	];
}

/** Devices shows how many entries the list has (the same number as "All" there). */
function useNetworkCounts(): Readonly<Record<string, number>> {
	const { data } = useLanTopology();
	return data ? { devices: rowsOf(data).length } : {};
}

/**
 * The Network app's sections (Traffic, Connectivity and Speed moved here from Activity, the check editor from Settings).
 * Traffic and Speed are part of the `activity` feature, as they were in Activity.
 */
export const networkNav: AppNav = {
	app: "network",
	native: true,
	roots: [
		{
			id: "overview",
			label: "Overview",
			href: "/network",
			icon: "dashboard",
		},
		{
			id: "devices",
			label: "Devices",
			href: "/network/devices",
			icon: "monitor-smartphone",
		},
		{
			id: "traffic",
			label: "Traffic",
			href: "/network/traffic",
			icon: "activity",
			feature: "activity",
		},
		{
			id: "connectivity",
			label: "Connectivity",
			href: "/network/connectivity",
			icon: "globe",
		},
		{
			id: "speed",
			label: "Speed",
			href: "/network/speed",
			icon: "gauge",
			feature: "activity",
		},
		{
			id: "automation",
			label: "Automation",
			href: "/network/automation",
			icon: "clock",
		},
	],
	useSidebar: useNetworkSidebar,
	useCounts: useNetworkCounts,
};

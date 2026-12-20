import type { ReactNode } from "react";
import { ConnectivityTab } from "@/features/connectivity";
import { SpeedTab } from "@/features/speedtest";
import { type AnyPageDef, definePage } from "@/page-def";
import { AutomationPage } from "./AutomationPage";
import { DeviceDetailPage } from "./DeviceDetailPage";
import { DevicesPage } from "./DevicesPage";
import { NetworkPage, type NetworkSectionId } from "./NetworkPage";
import { OverviewPage } from "./OverviewPage";
import { NetworkTab } from "./traffic/NetworkTab";

const row = (
	path: string,
	render: () => ReactNode,
	title = "Network",
	parent?: string,
) =>
	definePage({
		path,
		app: "network",
		windowKey: () => "network",
		title: () => title,
		...(parent ? { parent: () => parent } : {}),
		render,
	});

const section = (id: NetworkSectionId, view: ReactNode) => (
	<NetworkPage current={id}>{view}</NetworkPage>
);

// Network: one window; the section is the second segment (`/network/traffic`). Traffic, Connectivity and Speed are the
// views that were tabs of Activity; the old `/activity/<tab>` addresses redirect here (`features/activity/pages.tsx`).
export const networkPages: AnyPageDef[] = [
	row("/network", () => <OverviewPage />),
	row("/network/devices", () => <DevicesPage />, "Network", "/network"),
	// the MAC is percent-encoded in the address (`aa%3Abb%3A...`); the matcher and the router hand it over decoded
	definePage({
		path: "/network/devices/$mac",
		app: "network",
		windowKey: () => "network",
		title: () => "Network",
		parent: () => "/network/devices",
		render: ({ params }) => <DeviceDetailPage mac={params.mac} />,
	}),
	row(
		"/network/traffic",
		() => section("traffic", <NetworkTab />),
		"Network",
		"/network",
	),
	row(
		"/network/connectivity",
		() => section("connectivity", <ConnectivityTab />),
		"Network",
		"/network",
	),
	row(
		"/network/speed",
		() => section("speed", <SpeedTab />),
		"Network",
		"/network",
	),
	row("/network/automation", () => <AutomationPage />, "Network", "/network"),
];

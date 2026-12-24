import { createElement, type ReactNode } from "react";
import { DiskUseTab } from "@/features/diskuse/DiskUseTab";
import { ProcessesTab } from "@/features/processes";
import type { FeatureId } from "@/lib/trpc";
import { ContainersTab } from "./ContainersTab";
import { HardwareTab } from "./hardware";
import { OverviewTab } from "./OverviewTab";
import { SystemTab } from "./SystemTab";
import { VmsTab } from "./VmsTab";

export type ActivityTab = {
	/** The URL segment: `/activity/<id>`. */
	id: string;
	label: string;
	/** The line under the page title: what this tab is for. */
	subtitle: string;
	/** Shown only when this feature is on (an off feature is hidden, not disabled). */
	feature?: FeatureId;
	render: (at: ActivityAddress) => ReactNode;
};

/** What the address of a tab may name after it (Disk use: the box and the range). */
export type ActivityAddress = { box?: string; range?: string };

/** The Processes tab lives in its own feature folder (`features/processes`). A `null` slot leaves the tab out. */
export const PROCESSES_TAB: ActivityTab | null = {
	id: "processes",
	label: "Processes",
	subtitle: "Every process on the host, by what it uses",
	render: () => createElement(ProcessesTab),
};
const present = (tab: ActivityTab | null): tab is ActivityTab => tab !== null;

/** Every tab of this build, in the order the strip shows them. */
const CANDIDATES: (ActivityTab | null)[] = [
	{
		id: "overview",
		label: "Overview",
		subtitle: "What is using this host, and for how long",
		render: () => createElement(OverviewTab),
	},
	PROCESSES_TAB,
	{
		id: "use",
		label: "Disk use",
		subtitle: "Which app reads and writes the most",
		feature: "activity",
		render: (at) => createElement(DiskUseTab, at),
	},
	{
		id: "hardware",
		label: "Hardware",
		subtitle: "CPU, temperature, power, memory, disks and network health",
		feature: "activity",
		render: () => createElement(HardwareTab),
	},
	{
		id: "containers",
		label: "Containers",
		subtitle: "What each running container uses",
		feature: "docker",
		render: () => createElement(ContainersTab),
	},
	{
		id: "vms",
		label: "Machines",
		subtitle: "What each running machine uses",
		feature: "machines",
		render: () => createElement(VmsTab),
	},
	{
		id: "system",
		label: "System",
		subtitle: "Load, memory, disks, sensors and services",
		render: () => createElement(SystemTab),
	},
];

export const ACTIVITY_TABS: ActivityTab[] = CANDIDATES.filter(present);

/** The tab a URL segment names among the tabs this host has; anything else is the Overview. */
export function resolveActivityTab(
	id: string | undefined,
	features: readonly FeatureId[] | undefined,
): ActivityTab {
	const tabs = activityTabsFor(features);
	return tabs.find((t) => t.id === id) ?? (tabs[0] as ActivityTab);
}

export function activityTabsFor(
	features: readonly FeatureId[] | undefined,
): ActivityTab[] {
	return ACTIVITY_TABS.filter(
		(t) => !t.feature || features?.includes(t.feature),
	);
}

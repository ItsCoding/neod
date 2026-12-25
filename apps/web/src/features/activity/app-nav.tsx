import type { ActivityRow } from "@neo/shared";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { useFeatures } from "@/lib/features";
import { useActivityLive } from "./useActivity";

const byBusiestThenName = (a: ActivityRow, b: ActivityRow) =>
	b.cpuPct - a.cpuPct || a.name.localeCompare(b.name);

/** The running containers and machines of the last round of numbers; nothing before the first round or with Activity off. */
function useCounts(): Readonly<Record<string, number>> {
	const features = useFeatures();
	const { latest } = useActivityLive(features?.includes("activity") === true);
	if (!latest) return {};
	return {
		containers: latest.rows.filter((r) => r.kind === "container").length,
		vms: latest.rows.filter((r) => r.kind === "vm").length,
	};
}

/** Below the sections: every stack and every machine that is using the host, each opening its breakdown screen. */
function useActivitySidebar(): SidebarSection[] {
	const features = useFeatures();
	const live = features?.includes("activity") === true;
	const { latest } = useActivityLive(live);
	const colourOf = useMachineColourByName(
		latest?.rows.some((r) => r.kind === "vm") === true,
	);
	// Before the first round of numbers the headers stay with skeleton rows (rule 7); with Activity off there are none.
	if (!live) return [];
	const loading = !latest;
	const rows = latest?.rows ?? [];
	const sections: SidebarSection[] = [];
	const stacks = rows.filter((r) => r.kind === "stack").sort(byBusiestThenName);
	if (features?.includes("docker") && (loading || stacks.length > 0)) {
		sections.push({
			id: "by-stack",
			title: "By stack",
			loading,
			items: stacks.map((r) => ({
				id: `stack:${r.key}`,
				label: r.name,
				href: `/activity/containers/${encodeURIComponent(r.key)}`,
				icon: "layers",
			})),
		});
	}
	const machines = rows.filter((r) => r.kind === "vm").sort(byBusiestThenName);
	if (features?.includes("machines") && (loading || machines.length > 0)) {
		sections.push({
			id: "by-machine",
			title: "By machine",
			loading,
			items: machines.map((r) => ({
				id: `vm:${r.key}`,
				label: r.name,
				href: `/activity/vms/${encodeURIComponent(r.name)}`,
				icon: "monitor",
				colour: colourOf(r.name),
			})),
		});
	}
	return sections;
}

/**
 * The tabs of `tabs.ts`, in order, with their feature gates. Written out here because `tabs.ts` pulls in every tab's
 * component, and this record is read by the shell on every navigation; `app-navs.test.ts` keeps the two in step.
 */
export const activityNav: AppNav = {
	app: "activity",
	native: true,
	roots: [
		{
			id: "overview",
			label: "Overview",
			href: "/activity",
			icon: "dashboard",
		},
		{
			id: "processes",
			label: "Processes",
			href: "/activity/processes",
			icon: "list",
		},
		{
			id: "use",
			label: "Disk use",
			href: "/activity/use",
			icon: "hard-drive",
			feature: "activity",
		},
		{
			id: "hardware",
			label: "Hardware",
			href: "/activity/hardware",
			icon: "cpu",
			feature: "activity",
		},
		{
			id: "containers",
			label: "Containers",
			href: "/activity/containers",
			icon: "container",
			feature: "docker",
		},
		{
			id: "vms",
			label: "Machines",
			href: "/activity/vms",
			icon: "monitor",
			feature: "machines",
		},
		{
			id: "system",
			label: "System",
			href: "/activity/system",
			icon: "server",
		},
	],
	useSidebar: useActivitySidebar,
	useCounts,
};

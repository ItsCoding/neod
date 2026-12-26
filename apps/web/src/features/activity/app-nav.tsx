import type { ActivityRow } from "@neo/shared";
import type { AppNav, AppRoot } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { useFeatures } from "@/lib/features";
import { activityHref } from "./box-context";
import { useActivityLive } from "./useActivity";
import { useActivityBox } from "./useActivityBox";
import { useRowColour } from "./useOwners";

const byBusiestThenName = (a: ActivityRow, b: ActivityRow) =>
	b.cpuPct - a.cpuPct || a.name.localeCompare(b.name);

/** The last round of the computer the switch is on; a box without live numbers has none. */
function useChosenRound() {
	const features = useFeatures();
	const on = features?.includes("activity") === true;
	const shown = useActivityBox({ enabled: on });
	const away = shown.view !== null && shown.view.state !== "live";
	const { latest } = useActivityLive(on && !shown.pending && !away, shown.box);
	return { on, away, box: shown.box, latest: away ? null : latest };
}

/** The tabs' addresses name the box the switch is on, so that a tab link opened or copied shows the same computer. */
function useRoots(): readonly AppRoot[] {
	const features = useFeatures();
	const box = useActivityBox({
		enabled: features?.includes("activity") === true,
	}).view?.box;
	if (!box) return activityNav.roots;
	return activityNav.roots.map((root) => ({
		...root,
		// Disk use has the box in its path
		href:
			root.id === "use" ? `/activity/use/${box}` : activityHref(root.id, box),
	}));
}

/** The running containers and machines of the last round of numbers; nothing before the first round or with Activity off. */
function useCounts(): Readonly<Record<string, number>> {
	const { latest } = useChosenRound();
	if (!latest) return {};
	return {
		containers: latest.rows.filter((r) => r.kind === "container").length,
		vms: latest.rows.filter((r) => r.kind === "vm").length,
	};
}

/** Below the sections: every stack and every machine that is using the host, each opening its breakdown screen. */
function useActivitySidebar(): SidebarSection[] {
	const features = useFeatures();
	const { on, away, box, latest } = useChosenRound();
	const colourOf = useRowColour(
		latest?.rows.some((r) => r.kind === "vm") === true,
		box,
	);
	// Before the first round of numbers the headers stay with skeleton rows (rule 7); with Activity off there are none, and
	// none for a box that has no live numbers.
	if (!on || away) return [];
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
				href: activityHref(`containers/${encodeURIComponent(r.key)}`, box),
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
				href: activityHref(`vms/${encodeURIComponent(r.name)}`, box),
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
	useRoots,
	useSidebar: useActivitySidebar,
	useCounts,
};

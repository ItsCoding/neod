import { useRouterState } from "@tanstack/react-router";
import { useGo } from "@/components/shell/nav";
import { AppSidebar } from "@/features/native/AppSidebar";
import type { AppNav, AppRoot } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { useFeatures } from "@/lib/features";
import { dotOf, targetName } from "./labels";
import { useMaintenanceCounts, useOverview } from "./queries";
import { rowId, targetHref } from "./target-id";

/** The four sections of the app (the tabs of `TABS`), in order: the phone's pills and the first section of the window's sidebar. */
const ROOTS: readonly AppRoot[] = [
	{
		id: "overview",
		label: "Overview",
		href: "/maintenance",
		icon: "dashboard",
	},
	{
		id: "vulnerabilities",
		label: "Vulnerabilities",
		href: "/maintenance/vulnerabilities",
		icon: "shield-alert",
	},
	{
		id: "changelogs",
		label: "Changelogs",
		href: "/maintenance/changelogs",
		icon: "file-text",
	},
	{
		id: "auto-update",
		label: "Auto-update",
		href: "/maintenance/auto-update",
		icon: "refresh",
	},
];

/**
 * The sidebar of the Maintenance window: Overview (targets that need attention), Vulnerabilities (findings) and Changelogs
 * (reports) with their counts, then every target with its state dot. The counts come from the queries the tabs read, so they are
 * only asked for while Maintenance is switched on: with it off (or not known yet) the sidebar is the three plain sections.
 */
function MaintenanceSidebar() {
	const on = useFeatures()?.includes("updates") === true;
	return on ? <MaintenanceSidebarLive /> : <MaintenanceSidebarPlain />;
}

function MaintenanceSidebarPlain() {
	const go = useGo();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	return (
		<AppSidebar
			app="maintenance"
			sections={[
				{
					id: "sections",
					items: ROOTS.map(({ id, label, href, icon }) => ({
						id,
						label,
						href,
						icon,
					})),
				},
			]}
			pathname={pathname}
			onNavigate={go}
		/>
	);
}

function MaintenanceSidebarLive() {
	const go = useGo();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const overview = useOverview(false);
	const counts = useMaintenanceCounts();
	const rows = overview.data ?? [];
	const sections: SidebarSection[] = [
		{
			id: "sections",
			items: ROOTS.map((root) => ({
				id: root.id,
				label: root.label,
				href: root.href,
				icon: root.icon,
				...(counts[root.id] !== undefined ? { count: counts[root.id] } : {}),
			})),
		},
		{
			id: "targets",
			title: "Targets",
			loading: overview.isPending,
			empty: overview.isError ? "Could not read the targets" : "No targets yet",
			items: rows.map((row) => ({
				id: `target:${rowId(row)}`,
				label: targetName(row),
				href: targetHref(rowId(row)),
				icon: "server" as const,
				dot: dotOf(row),
			})),
		},
	];
	return (
		<AppSidebar
			app="maintenance"
			sections={sections}
			pathname={pathname}
			onNavigate={go}
		/>
	);
}

/**
 * Maintenance is one window. Wide frames have the sections and the targets in the sidebar; the phone has the sections as
 * pills on the root, and a target, a finding and a report are screens pushed on it.
 */
export const maintenanceNav: AppNav = {
	app: "maintenance",
	native: true,
	roots: ROOTS,
	Sidebar: MaintenanceSidebar,
	useCounts: useMaintenanceCounts,
};

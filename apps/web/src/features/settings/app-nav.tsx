import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { useFeatures } from "@/lib/features";
import { visibleGroups } from "./sections";

/**
 * The sidebar of the Settings window: one titled section per group (General, Account & security, Network & remote access, Apps &
 * data, System), with the tile icon of each page. Backups and Disks are links into their apps (marked with an arrow). A section
 * whose feature is off is left out, and a group with none is left out with it.
 */
function useSettingsSidebar(): SidebarSection[] {
	const features = useFeatures();
	return visibleGroups(features).map((group) => ({
		id: group.id,
		title: group.title,
		items: group.sections.map((s) => ({
			id: s.id,
			label: s.label,
			href: s.href,
			icon: s.icon,
			...(s.opens
				? {
						trail: "arrow-up-right" as const,
						trailLabel: `Opens the ${s.opens} app`,
					}
				: {}),
		})),
	}));
}

export const settingsNav: AppNav = {
	app: "settings",
	native: true,
	roots: [],
	listRoot: true,
	useSidebar: useSettingsSidebar,
};

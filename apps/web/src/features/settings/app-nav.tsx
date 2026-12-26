import type { AppNav } from "@/features/native/app-navs";
import type { SidebarSection } from "@/features/native/sidebar-model";
import { useFeatures } from "@/lib/features";
import { SETUP_HREF } from "./checklist/ChecklistCard";
import { progress } from "./checklist/model";
import { useChecklist } from "./checklist/use-checklist";
import { visibleGroups } from "./sections";

/**
 * The sidebar of the Settings window: one titled section per group (General, Account & security, Network & remote access, Apps &
 * data, System), with the tile icon of each page. Backups and Disks are links into their apps (marked with an arrow). A page
 * that is not built yet is faded and tagged "soon". A section whose feature is off is left out, and a group with none is left
 * out with it. Above them, while a step of "Finish setting up" waits, one row without a title with their number.
 */
function useSettingsSidebar(): SidebarSection[] {
	const features = useFeatures();
	const { items } = useChecklist();
	const { open } = progress(items);
	const setup: SidebarSection[] =
		open > 0
			? [
					{
						id: "setup",
						items: [
							{
								id: "setup",
								label: "Finish setting up",
								href: SETUP_HREF,
								icon: "rocket",
								count: open,
							},
						],
					},
				]
			: [];
	const groups: SidebarSection[] = visibleGroups(features).map((group) => ({
		id: group.id,
		title: group.title,
		items: group.sections.map((s) => ({
			id: s.id,
			label: s.label,
			href: s.href,
			icon: s.icon,
			...(s.soon === undefined ? {} : { off: true, tag: "soon" }),
			...(s.opens
				? {
						trail: "arrow-up-right" as const,
						trailLabel: `Opens the ${s.opens} app`,
					}
				: {}),
		})),
	}));
	return [...setup, ...groups];
}

export const settingsNav: AppNav = {
	app: "settings",
	native: true,
	roots: [],
	listRoot: true,
	useSidebar: useSettingsSidebar,
};

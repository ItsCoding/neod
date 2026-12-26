import type { AttentionItem } from "@neo/shared";
import type { MenuItem } from "@/components/ui/menu";
import { attentionHref } from "@/features/home/AttentionCard";
import { approveIdOf } from "@/lib/approve-link";
import { matchPage } from "@/pages";

/**
 * What the shell shows of `attention.list` besides the Overview card (P-41): a count per app for its Dock icon, and the rows of
 * the menu bar's popover. Pure, so the badge counts are unit-tested.
 */

/** How many items point into each app (`/disk/...` is Disk), by app id. Items with no page of their own count for no app. */
export function attentionByApp(
	items: readonly AttentionItem[],
): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const item of items) {
		const href = attentionHref(item);
		// the link to the popup of a waiting browser is no page of any app
		const app =
			href && !approveIdOf(href) ? matchPage(href)?.page.app : undefined;
		if (app) counts[app] = (counts[app] ?? 0) + 1;
	}
	return counts;
}

/**
 * The badge counts of the Dock (desktop) and the dock (phone): one per app, as `attentionByApp`. An app that counts its own
 * (the Assistant's chats that need the owner, Maintenance's security updates) keeps the larger of the two, so one cause is not
 * counted twice. On the phone the Overview, which lists every item, shows the total.
 */
export function dockBadges(
	items: readonly AttentionItem[],
	own: Readonly<Record<string, number>> = {},
	opts: { overviewTotal?: boolean } = {},
): Record<string, number> {
	const counts = attentionByApp(items);
	const badges: Record<string, number> = { ...counts };
	for (const [app, count] of Object.entries(own)) {
		badges[app] = Math.max(count, counts[app] ?? 0);
	}
	if (opts.overviewTotal && items.length > 0) badges.home = items.length;
	for (const app of Object.keys(badges)) if (!badges[app]) delete badges[app];
	return badges;
}

/** The popover of the menu bar's attention item: one row per item that opens the page that shows its cause. */
export function attentionMenu(items: readonly AttentionItem[]): MenuItem[] {
	return [
		{
			heading:
				items.length === 1
					? "1 item needs attention"
					: `${items.length} items need attention`,
		},
		...items.map(
			(item): MenuItem => ({
				label: item.title,
				icon: item.level === "error" ? "alert-circle" : "alert-triangle",
				href: attentionHref(item) ?? "/home",
				danger: item.level === "error",
			}),
		),
		{ divider: true },
		{ label: "Open Overview", icon: "dashboard", href: "/home" },
	];
}

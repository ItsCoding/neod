import type { AttentionItem } from "@neo/shared";
import type { MenuItem } from "@/components/ui/menu";
import { attentionCounter, attentionHref } from "@/features/home/attention";
import { approveIdOf } from "@/lib/approve-link";
import { matchPage } from "@/pages";
import type { StatusItem } from "./MenuBar";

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

/**
 * The menu bar's attention item: what is open, or that the list could not be read; null while there is neither. `onOpenList` is
 * given while the Overview's tile is hidden: the menu then opens the list itself, with its buttons.
 */
export function attentionStatus(
	items: readonly AttentionItem[],
	{ failed, onOpenList }: { failed: boolean; onOpenList?: () => void },
): StatusItem | null {
	const counter = attentionCounter(items.length, failed);
	if (!counter) return null;
	return {
		id: "attention",
		label: counter.label,
		icon: "alert-triangle",
		...(counter.count === "?" ? { text: "?" } : { count: counter.count }),
		tone: items.some((item) => item.level === "error") ? "bad" : "warn",
		// A popover with every item, each a link to the page that shows its cause (P-41).
		menu: attentionMenu(items, { failed, onOpenList }),
	};
}

/** The popover of the menu bar's attention item: one row per item that opens the page that shows its cause. */
export function attentionMenu(
	items: readonly AttentionItem[],
	{
		failed = false,
		onOpenList,
	}: {
		failed?: boolean;
		onOpenList?: (() => void) | undefined;
	} = {},
): MenuItem[] {
	const counter = attentionCounter(items.length, failed);
	return [
		...(counter ? [{ heading: counter.label }] : []),
		...items.map(
			(item): MenuItem => ({
				label: item.title,
				icon: item.level === "error" ? "alert-circle" : "alert-triangle",
				href: attentionHref(item) ?? "/home",
				danger: item.level === "error",
			}),
		),
		{ divider: true },
		...(onOpenList
			? [
					{
						label: "Open the list",
						icon: "list" as const,
						onSelect: onOpenList,
					},
				]
			: []),
		{ label: "Open Overview", icon: "dashboard", href: "/home" },
	];
}

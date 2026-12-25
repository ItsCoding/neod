import type { Color } from "@neo/shared";
import type { ReactElement, ReactNode } from "react";
import type { IconName } from "@/components/icons";
import type { StatusKind } from "@/components/ui/status-dot";
import { COMPACT_BELOW, SIDEBAR_OPEN_ABOVE } from "./layout";

/** A row of an app's sidebar: it goes to `href`, or runs `onSelect` (Docker's tunnel item opens a dialog). */
export type SidebarItem = {
	id: string;
	label: string;
	href?: string;
	onSelect?: () => void;
	count?: number;
	/** A few words at the end of the row ("Win 2": the session is open in another Terminal window). */
	tag?: string;
	/** The colour the owner gave what the row names: a line down its left. */
	colour?: Color | undefined;
	/** A small icon at the end of the row: the entry opens another app (Settings > Backups) and not a screen of this one. */
	trail?: IconName;
	/** What the trailing icon means in words, for assistive technology ("Opens the Backups app"); the entry's name stays as it is. */
	trailLabel?: string;
	/** A state dot (trailing); the item names its state in text for assistive technology. */
	dot?: StatusKind;
	/** Stands in the dot's place and says its state itself (a triangle where nothing answers). */
	mark?: ReactNode;
	/** What the dot says in text, where its kind's own word would be wrong ("Offline", not "Idle"). */
	dotText?: string;
	sub?: string;
	/** Drawn faded: what the row names cannot be reached now. */
	off?: boolean;
	/** The leading icon of every row (design rule 1); the map is next to the icon registry in `components/icons.tsx`. */
	icon?: IconName;
	/** An avatar, a tile or an OS mark instead of the icon. */
	lead?: ReactNode;
	/** Rows indented below this one (one level only: a child has no children of its own). */
	children?: SidebarItem[];
	/** Gives the row a menu of its own: gets the row as drawn and returns what stands in its place. */
	menu?: (row: ReactElement) => ReactNode;
};

export type SidebarSection = {
	id: string;
	title?: string;
	/** A dot in this colour before the title. */
	colour?: Color | undefined;
	/** A button beside the title ("+"), going to `href`. */
	action?: { label: string; icon: IconName; href: string };
	items: SidebarItem[];
	/** The list is still on its way: the header stays and 3 skeleton rows stand in for the items. */
	loading?: boolean;
	/** What a loaded, empty list says in a muted line ("No stacks yet"). */
	empty?: string;
	footer?: ReactNode;
	/** The same for the section's heading. */
	menu?: (heading: ReactElement) => ReactNode;
};

const pathOf = (href: string) =>
	(href.split(/[?#]/)[0] ?? "").replace(/\/+$/, "") || "/";

/** The item whose `href` is the longest path prefix of `pathname` (whole segments), or null. */
export function activeItemId(
	sections: readonly SidebarSection[],
	pathname: string,
): string | null {
	const path = pathOf(pathname);
	let best: { id: string; length: number } | null = null;
	for (const section of sections) {
		for (const item of section.items) {
			for (const row of [item, ...(item.children ?? [])]) {
				if (row.href === undefined) continue;
				const href = pathOf(row.href);
				const hit = path === href || path.startsWith(`${href}/`);
				if (hit && (best === null || href.length > best.length)) {
					best = { id: row.id, length: href.length };
				}
			}
		}
	}
	return best?.id ?? null;
}

/** A window wider than this starts with its sidebar open. */
export function sidebarOpenByDefault(width: number): boolean {
	return width > SIDEBAR_OPEN_ABOVE;
}

/**
 * Whether a window of an app with a sidebar draws it: never in a compact frame, else the window's own choice, else by width.
 * `pref` is `Win.sidebar` (null = by width).
 */
export function sidebarShown(input: {
	hasSidebar: boolean;
	pref: boolean | null;
	frameWidth: number;
}): boolean {
	if (!input.hasSidebar || input.frameWidth < COMPACT_BELOW) return false;
	return input.pref ?? sidebarOpenByDefault(input.frameWidth);
}

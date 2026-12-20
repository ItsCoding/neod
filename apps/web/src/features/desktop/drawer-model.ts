import type { AppRef, DesktopPrefs } from "@neo/shared";
import { fuzzy } from "@/lib/fuzzy";
import {
	GROUP_ORDER,
	GROUP_TITLES,
	type RegistryEntry,
	type RegistryGroup,
} from "./app-registry";
import { type DrawerFolder, foldersOf, sortByOrder } from "./placement";

/** What the App Drawer shows for a registry, the owner's arrangement and a search (spec 9.4). Pure. */

export type DrawerSection = {
	group: RegistryGroup;
	title: string;
	entries: RegistryEntry[];
};

export type DrawerView = {
	searching: boolean;
	/** Folders in the owner's order (not while searching). */
	folders: DrawerFolder[];
	/** Apps that are in no folder, by group (not while searching). */
	sections: DrawerSection[];
	/** Matches while searching, best first. */
	results: RegistryEntry[];
	/** Apps the owner hid. */
	hidden: RegistryEntry[];
};

export function buildDrawerView(
	entries: readonly RegistryEntry[],
	prefs: DesktopPrefs,
	query: string,
): DrawerView {
	const hidden = entries.filter((e) => e.hidden);
	const shown = entries.filter((e) => !e.hidden);
	const q = query.trim();
	if (q) {
		const hits: { entry: RegistryEntry; score: number }[] = [];
		for (const entry of shown) {
			const byTitle = fuzzy(q, entry.title);
			const byKeyword =
				byTitle ?? fuzzy(q, `${entry.kw} ${GROUP_TITLES[entry.group]}`);
			if (byKeyword)
				hits.push({
					entry,
					score: byKeyword.score + (byTitle ? 10 : 0),
				});
		}
		return {
			searching: true,
			folders: [],
			sections: [],
			results: hits.sort((a, b) => b.score - a.score).map((h) => h.entry),
			hidden,
		};
	}
	const folders = foldersOf(prefs, entries);
	const inFolder = new Set(
		prefs.placement.drawer.folders.flatMap((f) => f.refs),
	);
	const sections = GROUP_ORDER.map((group) => ({
		group,
		title: GROUP_TITLES[group],
		entries: sortByOrder(
			shown.filter((e) => e.group === group && !inFolder.has(e.ref)),
			prefs.placement.drawer.order,
		),
	})).filter((section) => section.entries.length > 0);
	return { searching: false, folders, sections, results: [], hidden };
}

/** The apps shown next to `ref`, in the order they are shown: what "Move earlier" reorders. */
export function siblingsOf(view: DrawerView, ref: AppRef): AppRef[] {
	for (const folder of view.folders)
		if (folder.entries.some((e) => e.ref === ref))
			return folder.entries.map((e) => e.ref);
	for (const section of view.sections)
		if (section.entries.some((e) => e.ref === ref))
			return section.entries.map((e) => e.ref);
	return [];
}

/** How many recent apps the Drawer shows. */
export const RECENT_ROW_MAX = 8;

/** The apps used last that are not open and that this desktop knows, in the order they were used, at most 8. */
export function recentRow(
	recents: readonly AppRef[],
	open: ReadonlySet<AppRef>,
	known: ReadonlySet<AppRef>,
): AppRef[] {
	return recents
		.filter((ref) => known.has(ref) && !open.has(ref))
		.slice(0, RECENT_ROW_MAX);
}

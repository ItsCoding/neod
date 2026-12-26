import type { ComponentType } from "react";
import type { IconName } from "@/components/icons";
import { activityNav } from "@/features/activity/app-nav";
import { assistantNav } from "@/features/assistant/app-nav";
import { backupsNav } from "@/features/backups/app-nav";
import type { DesktopState } from "@/features/desktop/types";
import { diskNav } from "@/features/disk/app-nav";
import { dockerNav } from "@/features/docker/app-nav";
import { dropNav } from "@/features/drop/app-nav";
import { filesNav } from "@/features/files/app-nav";
import { homeNav } from "@/features/home/app-nav";
import { machinesNav } from "@/features/machines/app-nav";
import { maintenanceNav } from "@/features/maintenance/app-nav";
import { memoryNav } from "@/features/memory/app-nav";
import { networkNav } from "@/features/network/app-nav";
import { notesNav } from "@/features/notes/app-nav";
import { settingsNav } from "@/features/settings/app-nav";
import { storeNav } from "@/features/store/app-nav";
import { terminalNav } from "@/features/terminal/app-nav";
import type { FeatureId } from "@/lib/trpc";
import type { BuiltinAppId } from "@/page-def";
import type { SidebarSection } from "./sidebar-model";

export type AppRoot = {
	id: string;
	label: string;
	href: string;
	/** Every root has a leading icon (design rule 1); the map is next to the icon registry in `components/icons.tsx`. */
	icon: IconName;
	count?: number;
	/** Shown only when this feature is on (an off feature is hidden, not disabled): the Activity tabs. */
	feature?: FeatureId;
};

export type AppNav = {
	app: BuiltinAppId;
	/** The app has been moved into one window with its own screen stack; until then each page keeps its window. */
	native: boolean;
	/**
	 * A native app that has several windows on the desktop (Files): each window keeps the key its page gives it (`files:<instance>`)
	 * instead of the one key of the app. The phone has one window of the app all the same.
	 */
	severalWindows?: boolean;
	/**
	 * Desktop: where a link into the app goes when the app has one Dock entry but several windows (Terminal): the address
	 * of the window that shall show it. Applied by `openHref` before it picks the window.
	 */
	resolveHref?: (href: string, state: DesktopState) => string;
	/** Root sections in order: phone pill tabs and the first sidebar section. Empty for single-page apps (Overview). */
	roots: readonly AppRoot[];
	/** The roots where their addresses say more than the record's (Activity: the computer the switch is on). */
	useRoots?: () => readonly AppRoot[];
	/** Further sidebar sections (live lists). Called inside the app frame. */
	useSidebar?: () => SidebarSection[];
	/** Live counts of the roots by root id (Activity: running containers and machines); a root without one shows none. */
	useCounts?: () => Readonly<Record<string, number>>;
	/** Live attention dots of the roots by root id, for the phone's pills (Memory: a project waits for an answer). */
	useDots?: () => Readonly<Record<string, boolean>>;
	/** The phone's pills are names alone, without icon and count (Memory). */
	plainPills?: boolean;
	/** The root is itself a list shown in the sidebar on wide frames (Settings, Notes, Files, Assistant). */
	listRoot?: boolean;
	/** A sidebar of the app's own instead of sections (the Notes tree, the Files places and tree, the Assistant chat rail). */
	Sidebar?: ComponentType;
	/** The sidebar of a window has a drag handle; the width is remembered per browser (`neo.sidebar-width.<app>`). Files only so far. */
	resizableSidebar?: boolean;
};

/**
 * Every built-in app's navigation record. The records are plain objects: an app's milestone flips `native` in its own
 * `features/<app>/app-nav.tsx`, and tests may do the same to try a native app.
 */
export const APP_NAVS: Record<BuiltinAppId, AppNav> = {
	home: homeNav,
	machines: machinesNav,
	docker: dockerNav,
	terminal: terminalNav,
	files: filesNav,
	notes: notesNav,
	activity: activityNav,
	maintenance: maintenanceNav,
	assistant: assistantNav,
	settings: settingsNav,
	backups: backupsNav,
	disk: diskNav,
	drop: dropNav,
	network: networkNav,
	store: storeNav,
	memory: memoryNav,
};

/** The record of a registry app id (`machines`), or undefined for apps that are not built in (`svc:`, `browser`, custom). */
export function navOf(app: string): AppNav | undefined {
	return Object.hasOwn(APP_NAVS, app)
		? APP_NAVS[app as BuiltinAppId]
		: undefined;
}

/** A native app has a sidebar when it lists sections, a list root, live sections or a sidebar of its own. */
export function hasSidebar(nav: AppNav | undefined): boolean {
	return (
		nav !== undefined &&
		nav.native &&
		(nav.roots.length > 0 ||
			nav.listRoot === true ||
			nav.useSidebar !== undefined ||
			nav.Sidebar !== undefined)
	);
}

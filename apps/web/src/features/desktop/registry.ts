import type { ComponentType } from "react";
import type { IconName } from "@/components/icons";
import type { FeatureId } from "@/lib/trpc";
import type { Size, WinId } from "./types";

/**
 * The shape the Dock, the launcher and the window manager read for an app (spec section 6). The built-in apps live
 * in `builtin-apps.ts`; M9 merges service, detected and custom apps into the same list.
 */
export type AppTone = "blue" | "purple" | "teal" | "gray" | "orange" | "green";

/** What a window passes to its content. */
export type WindowContentProps = {
	id: WinId;
	app: string;
	href: string | null;
	svc: string | null;
};

/** An entry of an app's Dock menu and of the launcher ("New machine"): opens the page `href` in a window. */
export type AppAction = { label: string; href: string; icon?: IconName };

export type AppDef = {
	id: string;
	title: string;
	icon: IconName;
	tone: AppTone;
	/** Single-instance apps focus their window; multi-instance apps open a new one each time. */
	single: boolean;
	defaultSize: Size;
	minSize: Size;
	/** Search terms of the launcher. */
	kw?: string;
	/** Loads the content on first use (heavy pages stay out of the shell chunk). */
	load: () => Promise<{ default: ComponentType<WindowContentProps> }>;
	/** The app exists only while this feature is on. */
	feature?: FeatureId;
	/** Page apps: where the app's own window starts (a row of the page table) and that window's key. */
	launchHref?: string;
	launchKey?: string;
	/** The letter after "G" that goes to the app ("G" then "M": Machines). The shortcut list and the matcher are built from these. */
	goKey?: string;
	/** More ways to start the app ("New machine"). */
	actions?: AppAction[];
	/**
	 * Not offered by the launcher, "Open" or "Pin to Dock": windows of the app are opened only by their own entry
	 * points (service windows come from the Services list, a deep link or "Open in desktop").
	 */
	hidden?: boolean;
	/**
	 * Apps that are not built in (a route, a custom app, a link) have a Dock entry of their own once pinned: `ref` is the
	 * pin (`svc:<routeId>`, `app:<id>`), `svc` the route whose service windows belong to the entry, and `open` starts it.
	 * Built-in apps leave all three out (their ref is `builtin:<id>`).
	 */
	ref?: string;
	svc?: string;
	open?: () => void;
	/** The app's own icon (a same-origin URL), drawn instead of `icon` while it loads; `icon` is the fallback. */
	iconUrl?: string | undefined;
};

/** The ref under which an app is pinned. */
export const refOfApp = (app: Pick<AppDef, "id" | "ref">): string =>
	app.ref ?? `builtin:${app.id}`;

export function findApp(
	apps: readonly AppDef[],
	id: string,
): AppDef | undefined {
	return apps.find((app) => app.id === id);
}

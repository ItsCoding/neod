import { navOf } from "@/features/native/app-navs";
import { SETTINGS_SECTIONS } from "@/features/settings/sections";
import { composeTitle } from "./compose-title";
import { type AppDef, findApp } from "./registry";
import type { Win } from "./types";

/** The title of a window everywhere the shell shows it (title bar, Window menu, Dock menu, palette): "App — Page" (P-47). */

const pathOf = (href: string) => href.split(/[?#]/, 1)[0] ?? href;

/**
 * The name of the section of an app that `href` is on: the root of its navigation (Docker: "Containers") or the page of
 * Settings ("Access by network"). The app's own start page names nothing (the window is "Docker", not "Docker — Stacks").
 */
export function pageLabelOf(app: string, href: string | null): string | null {
	if (!href) return null;
	const path = pathOf(href);
	const start = findStart(app);
	if (app === "settings") {
		// "Finish setting up" has no row among the sections
		if (path === "/settings/setup") return "Finish setting up";
		const section = SETTINGS_SECTIONS.find(
			(s) => !s.opens && (path === s.href || path.startsWith(`${s.href}/`)),
		);
		return section?.label ?? null;
	}
	const roots = navOf(app)?.roots ?? [];
	const exact = roots.find((root) => pathOf(root.href) === path);
	if (exact) return pathOf(exact.href) === start ? null : exact.label;
	const within = roots
		.filter(
			(root) =>
				pathOf(root.href) !== start && path.startsWith(`${pathOf(root.href)}/`),
		)
		.sort((a, b) => b.href.length - a.href.length)[0];
	return within?.label ?? null;
}

/** The start page of an app, from its navigation: the first root (or the page the app opens on). */
function findStart(app: string): string | null {
	const first = navOf(app)?.roots[0];
	return first ? pathOf(first.href) : null;
}

/** The app's own name for a window of a page app; undefined for a web app, a link or a custom app. */
export function appTitleOf(
	win: Pick<Win, "app" | "svc">,
	apps: readonly AppDef[],
): string | undefined {
	if (win.svc) return undefined;
	const def = findApp(apps, win.app);
	return def && navOf(win.app) ? def.title : undefined;
}

/** The title of a window: the app's name, then the page it shows. Web apps and apps without a page keep their own title. */
export function windowTitle(
	win: Pick<Win, "app" | "title" | "href" | "svc">,
	apps: readonly AppDef[],
): string {
	if (win.svc) return win.title;
	const def = findApp(apps, win.app);
	if (!def || !navOf(win.app)) return win.title;
	const page =
		win.title !== def.title && win.title !== ""
			? win.title
			: pageLabelOf(win.app, win.href);
	return composeTitle(def.title, page);
}

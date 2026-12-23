import { navOf } from "@/features/native/app-navs";
import { appKeyOf } from "@/features/native/nav-model";
import { matchPage } from "@/pages";
import { newInstance } from "./dock-model";
import { DEFAULT_SIZE } from "./limits";
import type { AppDef } from "./registry";
import { findApp } from "./registry";
import type { DesktopController } from "./store";
import type { WinId } from "./types";

/**
 * Opens the window of a page: finds the page-table row of `href`, the app that owns it and the window key (one window
 * per key), then focuses the window with that key and navigates it to `href`, or creates one. Returns the window id,
 * or null when `href` is not a page of an available app or the window limit stopped it. This is `wm.open(href)` of
 * the spec: the navigation blocker of every window, the launcher, the Dock and the deep link all go through it.
 */
export function openHref(
	controller: DesktopController,
	apps: readonly AppDef[],
	href: string,
): WinId | null {
	const first = matchPage(href);
	if (!first) return null;
	const app = findApp(apps, first.page.app);
	if (!app) return null;
	// An app with one Dock entry and several windows (Terminal) says itself which window a link goes to.
	let target =
		navOf(app.id)?.resolveHref?.(href, controller.store.getState()) ?? href;
	// A link into a page app with several windows (Files) that names no window opens a new one; with an instance it comes to
	// that window.
	if (!app.single && !(first.search as { instance?: string }).instance) {
		const url = new URL(href, "http://neo.invalid");
		url.searchParams.set("instance", newInstance());
		target = `${url.pathname}${url.search}`;
	}
	const { page, params, search } = matchPage(target) ?? first;
	const size = page.windowSize ?? app.defaultSize ?? DEFAULT_SIZE;
	return controller.open({
		app: app.id,
		key: appKeyOf(target, "desktop") ?? page.windowKey(params, search),
		href: target,
		title: page.title(params, search),
		single: true,
		size,
		min: app.minSize,
	});
}

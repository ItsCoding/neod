import type { BuiltinAppId } from "@/page-def";
import { matchPage } from "@/pages";
import { APP_NAVS } from "./app-navs";

const isNativeApp = (app: BuiltinAppId): boolean => APP_NAVS[app].native;

/**
 * The window (desktop) or app (phone) an href belongs to (native UI spec 4.1), or null for hrefs that are not a page.
 * A native app is one window keyed by its app id, whatever screen it shows; an app that is not native yet keeps one
 * window per detail (the row's own key); so does a native app with several windows (Files), whose page names the window.
 * On the phone every app is keyed by its id: there are no windows to close.
 */
export function appKeyOf(
	href: string,
	platform: "desktop" | "phone",
	isNative: (app: BuiltinAppId) => boolean = isNativeApp,
): string | null {
	const match = matchPage(href);
	if (!match) return null;
	const several = APP_NAVS[match.page.app].severalWindows === true;
	if (platform === "phone" || (isNative(match.page.app) && !several))
		return match.page.app;
	return match.page.windowKey(match.params, match.search);
}

/**
 * The "up" screen of an href (the hero's back link, the phone navigation bar's back), or null on a root or a non-page.
 * A row whose root and detail share one path (Files: the places list and a folder are both `/files`) names its own
 * address as the parent of the root: that is a root too.
 */
export function parentHref(href: string): string | null {
	const match = matchPage(href);
	if (!match?.page.parent) return null;
	const up = match.page.parent(match.params, match.search);
	return up === href ? null : up;
}

/** A screen the app starts on: a page of the table without a parent. Hrefs that are not pages are not roots. */
export function isRootHref(href: string): boolean {
	return matchPage(href) !== null && parentHref(href) === null;
}

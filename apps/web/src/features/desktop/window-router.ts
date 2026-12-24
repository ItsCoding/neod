import {
	type AnyRouter,
	createMemoryHistory,
	createRootRoute,
	createRouter,
	Outlet,
} from "@tanstack/react-router";
import { type ComponentType, createElement, type ReactNode } from "react";
import { appKeyOf } from "@/features/native/nav-model";
import { buildPageRoutes } from "@/page-routes";
import { matchPage } from "@/pages";

/** What the navigation blocker of a window does with a navigation (spec 2.2). */
export type NavigationDecision =
	| { allow: true }
	| {
			allow: false;
			/** The other window to open or focus; null when the navigation is simply refused. */
			open: string | null;
	  };

/** The window of an href on the desktop: the app's one window when it is native, else the row's own key. */
const desktopKeyOf = (href: string) => appKeyOf(href, "desktop");

export type HistoryAction = "PUSH" | "REPLACE" | "BACK" | "FORWARD" | "GO";

/**
 * The blocker rule of a window, pure so it is tested as a table.
 * - The same window key: the navigation stays in the window (tabs of a machine, wizard steps, `/settings` to a section).
 * - A PUSH to another key is cross-app navigation: refused here, and the target window is opened or focused.
 * - A REPLACE to another key of the same app is a redirect (`/terminal` to `/terminal/<id>`): allowed. The host re-keys
 *   the window from the settled location, because a `beforeLoad` redirect reaches the blocker only as a REPLACE to the
 *   pre-redirect href. A REPLACE into another app is treated like a PUSH.
 * - A target that is not a page (`/login`, `/desktop`, an unknown path), whatever the action, is refused; history steps
 *   to another window are refused without opening anything.
 */
export function decideNavigation(
	currentHref: string,
	nextHref: string,
	action: HistoryAction,
	keyOf: (href: string) => string | null = desktopKeyOf,
): NavigationDecision {
	const current = matchPage(currentHref);
	const currentKey = current ? keyOf(currentHref) : null;
	const next = matchPage(nextHref);
	const nextKey = keyOf(nextHref);
	if (next === null || nextKey === null) {
		return { allow: false, open: null };
	}
	if (currentKey === null || currentKey === nextKey) return { allow: true };
	// A redirect stays in its own app; into another app it is a navigation like any other (the Dock groups by app).
	if (action === "REPLACE" && current?.page.app === next.page.app) {
		return { allow: true };
	}
	if (action !== "PUSH" && action !== "REPLACE") {
		return { allow: false, open: null };
	}
	return { allow: false, open: nextHref };
}

/** What the window router calls back into: the host (`WindowRouterHost`) implements it. */
export type WindowPort = {
	/** Opens or focuses the window of `href`; true when it did. */
	open(href: string): boolean;
};

export type WindowRouter = {
	router: AnyRouter;
	/** Puts the blocker back after `release` (React StrictMode runs an effect's cleanup and setup once on mount). */
	block(): void;
	/** Removes the blocker. */
	release(): void;
};

/**
 * One router per window: the page table under a bare root, on a memory history that starts at `initialHref`, with the
 * navigation blocker above. Pages inside keep calling `useGo`, `NavLink`, `Navigate` and `useRouterState`.
 */
export function createWindowRouter(
	initialHref: string,
	port: WindowPort,
	options: {
		/** The window key of an href (the phone keys by app); default: the desktop's. */
		keyOf?: (href: string) => string | null;
		/** Wraps every page: the app frame of a window (`WindowAppFrame`). Inside the router, so it can read the location. */
		frame?: ComponentType<{ children: ReactNode }>;
		/**
		 * Asked about a navigation that stays in this window: true keeps the screen (unsaved work, `useLeaveQuestion`).
		 */
		stay?: (current: string, next: string) => boolean | Promise<boolean>;
	} = {},
): WindowRouter {
	const keyOf = options.keyOf ?? desktopKeyOf;
	const Frame = options.frame;
	const root = createRootRoute({
		component: () =>
			Frame
				? createElement(Frame, null, createElement(Outlet))
				: createElement(Outlet),
		notFoundComponent: () =>
			createElement(
				"p",
				{ className: "muted wm-gone" },
				"This page does not exist.",
			),
	});
	const routeTree = root.addChildren(buildPageRoutes(root));
	const history = createMemoryHistory({ initialEntries: [initialHref] });
	const router = createRouter({
		routeTree,
		history,
		// A crash in a page reaches the window's error boundary ("Reload window"), not the router's generic card.
		defaultErrorComponent: ({ error }) => {
			throw error;
		},
	});
	let unblock: (() => void) | null = null;
	const block = () => {
		if (unblock) return;
		unblock = history.block({
			blockerFn: ({ currentLocation, nextLocation, action }) => {
				const decision = decideNavigation(
					currentLocation.href,
					nextLocation.href,
					action as HistoryAction,
					keyOf,
				);
				if (decision.allow) {
					// what follows a save or a delete loses nothing (`DONE`); a history step back to such an entry is a step of its own
					const state = nextLocation.state as
						| { neodDone?: boolean }
						| undefined;
					if (state?.neodDone && (action === "PUSH" || action === "REPLACE"))
						return false;
					return (
						options.stay?.(currentLocation.href, nextLocation.href) ?? false
					);
				}
				if (decision.open) port.open(decision.open);
				return true;
			},
			// A memory history has no unload to guard.
			enableBeforeUnload: false,
		});
	};
	block();
	return {
		router,
		block,
		release() {
			unblock?.();
			unblock = null;
		},
	};
}

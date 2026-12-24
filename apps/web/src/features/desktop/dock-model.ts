import type { AppRef } from "@neo/shared";
import { navOf } from "@/features/native/app-navs";
import { appKeyOf } from "@/features/native/nav-model";
import { titleOf } from "@/pages";
import { requestBrowserTab } from "./browser-launch";
import { deskNumber } from "./desk-model";
import { type AppDef, refOfApp } from "./registry";
import type { DesktopController } from "./store";
import type { DesktopState, Win, WinId } from "./types";

/** The Dock's contents derived from the window state (spec 9.3). Pure, so it is unit-tested. */

export type DockApp = {
	app: AppDef;
	pinned: boolean;
	/** Windows of this app in opening order (minimized ones included). */
	windows: Win[];
	/** Its windows on the shown desktop (minimized ones included). */
	here: Win[];
	/** With windows only elsewhere: the number of the desktop its top window is on; else null. */
	away: number | null;
	/** One of its windows is the focused one. */
	focused: boolean;
	/** Sum of the window badges and the app's own count (0 when none). */
	badge: number;
};

export type DockModel = {
	/** Pinned apps in pin order, then running apps that are not pinned. */
	apps: DockApp[];
	/** Minimized windows, each as its own entry. */
	minimized: Win[];
};

const idNumber = (id: WinId) => Number(id.slice(1));

export function buildDockModel(
	state: DesktopState,
	apps: readonly AppDef[],
	pins: readonly string[],
	/** Counts an app shows besides its windows' (the Assistant: the chats that need the owner), by app id. */
	appBadges: Readonly<Record<string, number>> = {},
	/** The picture of a route's own icon (see `ServiceIconOf`); a web app entry falls back to the globe without it. */
	serviceIcon?: (svc: string | null) => string | undefined,
): DockModel {
	const wins = Object.values(state.windows).sort(
		(a, b) => idNumber(a.id) - idNumber(b.id),
	);
	// A pin is a ref (`builtin:machines`, `svc:<routeId>`, `app:<id>`); a bare id still means the built-in app.
	const defOf = (pin: string): AppDef | undefined =>
		apps.find((app) => refOfApp(app) === pin || app.id === pin);
	// The service windows of a pinned route belong to its own Dock entry; every other web app window gets an entry of its
	// own too (native UI B1.3), made from the generic app the window belongs to, not one "Web apps" entry for all of them.
	const pinnedRoutes = new Map<string, AppDef>();
	for (const pin of pins) {
		const def = defOf(pin);
		if (def?.svc) pinnedRoutes.set(def.svc, def);
	}
	const ofRoute = new Map<string, AppDef>();
	const groupOf = (win: Win): string => {
		if (!win.svc) return win.app;
		const pinned = pinnedRoutes.get(win.svc);
		if (pinned) return pinned.id;
		const base = apps.find((app) => app.id === win.app);
		if (!base) return win.app;
		const id = `svc:${win.svc}`;
		if (!ofRoute.has(id)) {
			ofRoute.set(id, {
				...base,
				id,
				ref: id,
				svc: win.svc,
				title: win.title,
				single: true,
				hidden: false,
				iconUrl: serviceIcon?.(win.svc),
				// the windows are running: nothing starts it again
				open: undefined,
			});
		}
		return id;
	};
	const byApp = new Map<string, Win[]>();
	for (const win of wins) {
		const key = groupOf(win);
		const list = byApp.get(key) ?? [];
		list.push(win);
		byApp.set(key, list);
	}
	const entry = (app: AppDef, pinned: boolean): DockApp => {
		const windows = byApp.get(app.id) ?? [];
		const here = windows.filter((win) => win.desk === state.desk);
		const top = [...windows].sort(
			(a, b) => state.order.indexOf(b.id) - state.order.indexOf(a.id),
		)[0];
		return {
			app,
			pinned,
			windows,
			here,
			away: top && here.length === 0 ? deskNumber(state, top.desk) : null,
			focused: windows.some((win) => win.id === state.focused),
			badge:
				windows.reduce((sum, win) => sum + (win.badge ?? 0), 0) +
				(appBadges[app.id] ?? 0),
		};
	};
	const result: DockApp[] = [];
	const seen = new Set<string>();
	for (const pin of pins) {
		const app = defOf(pin);
		if (!app || seen.has(app.id)) continue;
		seen.add(app.id);
		result.push(entry(app, true));
	}
	// Running apps that are not pinned follow, in the order their first window opened.
	for (const win of wins) {
		const key = groupOf(win);
		if (seen.has(key)) continue;
		const app =
			ofRoute.get(key) ?? apps.find((candidate) => candidate.id === key);
		if (!app) continue;
		seen.add(app.id);
		result.push(entry(app, false));
	}
	return {
		apps: result,
		minimized: wins.filter((win) => win.state === "minimized"),
	};
}

export type DockClick =
	| { type: "open" }
	| { type: "focus"; id: WinId }
	| { type: "minimize"; id: WinId };

/**
 * What clicking an app's Dock icon does: open it when it has no window; minimize its only window when that one
 * has the focus; otherwise bring its top-most window forward (restoring it when minimized). A page app with several windows
 * (Files) opens a new window on every click: its windows are reached from the Dock menu, which lists them.
 *
 * Only the windows of the shown desktop count; an app whose windows are all elsewhere is gone to, never opened twice.
 */
export function dockClickAction(
	state: DesktopState,
	entry: DockApp,
): DockClick {
	const here = entry.windows.filter((win) => win.desk === state.desk);
	if (
		entry.windows.length === 0 ||
		(!entry.app.single && entry.app.launchHref !== undefined && here.length > 0)
	)
		return { type: "open" };
	// Z-order decides which window is "top-most"; shown windows win over minimized ones.
	const ranked = [...(here.length > 0 ? here : entry.windows)].sort(
		(a, b) => state.order.indexOf(b.id) - state.order.indexOf(a.id),
	);
	const top =
		ranked.find((win) => win.state !== "minimized") ?? (ranked[0] as Win);
	const shown = here.filter((win) => win.state !== "minimized");
	if (
		shown.length === 1 &&
		state.focused === top.id &&
		top.state !== "minimized"
	) {
		return { type: "minimize", id: top.id };
	}
	return { type: "focus", id: top.id };
}

/**
 * Icon size under the pointer: `max` right under it, falling off smoothly to `base` at 2.4 icon widths away.
 */
export function magnifiedSize(
	distance: number,
	base: number,
	max: number,
): number {
	const range = base * 2.4;
	const t = Math.min(1, Math.max(0, 1 - distance / range));
	const smooth = (1 - Math.cos(Math.PI * t)) / 2;
	return Math.round(base + (max - base) * smooth);
}

/**
 * A token that tells the windows of one multi-instance page app apart (short, lower case, what `/files` accepts). It starts
 * with a letter: the router reads a search value of digits alone as a number, and the page would drop it. A later token
 * sorts after an earlier one: the Terminal numbers its windows by that, the same after a reload.
 */
export function newInstance(): string {
	// The time first (padded, so the tokens sort in the order they were made), then a few random characters.
	const time = Date.now().toString(36).padStart(9, "0");
	return `w${time}${Math.random().toString(36).slice(2, 5)}`;
}

/** Opens a window for an app, or focuses its existing one (single-instance apps). A page app with several windows (Files) always opens a new one. */
export function openApp(
	controller: DesktopController,
	app: AppDef,
	extra: { href?: string | null; forceNew?: boolean } = {},
): WinId | null {
	// A route, a custom app or a link starts itself (a window, or a tab for what cannot be framed).
	if (app.open) {
		app.open();
		return null;
	}
	// A page app opens the window of its start page: one window per page-table key (`launchKey`). "Open" from the Dock
	// menu of a single-instance page app with no window does the same (it used to open an empty window).
	if (app.launchHref !== undefined && app.single) {
		// One Dock entry, several windows (Terminal): a launch brings the top window forward, "New window" adds one.
		if (navOf(app.id)?.severalWindows && extra.href === undefined) {
			const state = controller.store.getState();
			// A window here before one on another desktop (which is then gone to).
			const top =
				state.order.findLast(
					(id) =>
						state.windows[id]?.app === app.id &&
						state.windows[id]?.desk === state.desk,
				) ?? state.order.findLast((id) => state.windows[id]?.app === app.id);
			if (top !== undefined && !extra.forceNew) {
				controller.store.dispatch({ type: "focus", id: top });
				return top;
			}
			if (top !== undefined) {
				const href = `${app.launchHref}?instance=${newInstance()}`;
				return controller.open({
					app: app.id,
					key: appKeyOf(href, "desktop") ?? app.id,
					href,
					title: app.title,
					single: true,
					size: app.defaultSize,
					min: app.minSize,
				});
			}
		}
		return controller.open({
			app: app.id,
			key: app.launchKey ?? app.id,
			href: extra.href ?? app.launchHref,
			title: app.title,
			single: true,
			size: app.defaultSize,
			min: app.minSize,
		});
	}
	// A window of a page app with several windows (Files), for every launch: its address carries an `instance`, which keeps
	// its key apart.
	if (app.launchHref !== undefined) {
		const href = extra.href ?? `${app.launchHref}?instance=${newInstance()}`;
		return controller.open({
			app: app.id,
			key: appKeyOf(href, "desktop") ?? app.id,
			href,
			title: titleOf(href) ?? app.title,
			single: true,
			size: app.defaultSize,
			min: app.minSize,
		});
	}
	const single = app.single && !extra.forceNew;
	// A launch of the Browser while its window is open focuses it and asks it for a new tab (always a new one, up to eight).
	const browserOpen =
		app.id === "browser" &&
		single &&
		Object.values(controller.store.getState().windows).some(
			(w) => w.key === app.id,
		);
	// A numbered key must not meet one restored from the saved layout (the counter restarts from the window count).
	const taken = new Set(
		Object.values(controller.store.getState().windows).map((w) => w.key),
	);
	let seq = controller.store.getState().seq + 1;
	while (taken.has(`${app.id}:${seq}`)) seq += 1;
	const id = controller.open({
		app: app.id,
		key: single ? app.id : `${app.id}:${seq}`,
		title: app.title,
		href: extra.href ?? null,
		single,
		size: app.defaultSize,
		min: app.minSize,
	});
	if (browserOpen && id !== null) requestBrowserTab();
	return id;
}

/** The ref of the app a window belongs to (for the Recent row); null when the app is no longer known. */
export function refOfWindow(
	win: Pick<Win, "app" | "svc">,
	apps: readonly AppDef[],
): AppRef | null {
	if (win.svc) {
		const pinned = apps.find((app) => app.svc === win.svc);
		return (pinned ? refOfApp(pinned) : `svc:${win.svc}`) as AppRef;
	}
	const app = apps.find((candidate) => candidate.id === win.app);
	return app ? (refOfApp(app) as AppRef) : null;
}

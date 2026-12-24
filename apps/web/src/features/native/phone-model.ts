/**
 * The phone shell's state (native UI spec 6): which app is in front, which apps stay mounted (each with its own screen
 * stack) and where each of them is. Pure, so it is tested as a table.
 */
import { matchPage } from "@/pages";
import type { AppId } from "./app-host";
import { appKeyOf } from "./nav-model";

/**
 * At most this many apps without unsaved work stay mounted (hidden, with their stacks); the least recently fronted one is
 * dropped. An app with unsaved work (`kept`) is never dropped and takes none of these places.
 */
export const MAX_MOUNTED = 6;

export type PhoneState = {
	/** The app on screen, the app library, or nothing yet. */
	front: AppId | "library" | null;
	/** Mounted apps, least recently fronted first. */
	mounted: AppId[];
	/**
	 * The same apps in the order they were first mounted, which never changes while they stay mounted. This is the order they are
	 * drawn in: moving an app's element in the document reloads a framed app, so recency must not decide the drawing order.
	 */
	order: AppId[];
	/** Where each mounted app is. A missing entry means the app's launch href (its root). */
	hrefs: Partial<Record<AppId, string>>;
	/** The app a web app was opened from: its back returns there. */
	openedFrom: Partial<Record<AppId, AppId>>;
	/** The app that was in front when the library was opened. */
	beforeLibrary: AppId | null;
	/** Apps with unsaved text or a running upload: unmounting them would lose it. */
	kept: AppId[];
	/** Those of them whose screen would lose it if the dock icon took the app to its root. */
	blocking: AppId[];
};

export const initialPhoneState: PhoneState = {
	front: null,
	mounted: [],
	order: [],
	hrefs: {},
	openedFrom: {},
	beforeLibrary: null,
	kept: [],
	blocking: [],
};

export type PhoneAction =
	/** Brings `app` forward at `href`; without an href an app in front pops to its root, unless that would lose unsaved work. */
	| { type: "open"; app: AppId; href?: string; from?: AppId }
	/** Brings a mounted (or new) app forward and leaves its stack as it is. */
	| { type: "front"; app: AppId }
	| { type: "popToRoot"; app: AppId }
	/**
	 * The app has (or no longer has) work that unmounting it would lose. `blocks: false` when going to the app's root loses
	 * none of it (the page stays, or asks first); left out, it would.
	 */
	| { type: "keep"; app: AppId; on: boolean; blocks?: boolean }
	/** The app's router settled at `href`. */
	| { type: "navigated"; app: AppId; href: string }
	/** Shows or leaves the app library. */
	| { type: "library" }
	/** The back of a web app: to the app it was opened from, else the most recent other app, else the library. */
	| { type: "back"; app: AppId };

/** `app` as the most recent mounted app; of those without unsaved work the oldest beyond `MAX_MOUNTED` are dropped with their stacks. */
function mount(state: PhoneState, app: AppId): PhoneState {
	const all = [...state.mounted.filter((other) => other !== app), app];
	const free = all.filter((other) => !state.kept.includes(other));
	const dropped = free
		.filter((other) => other !== app)
		.slice(0, Math.max(0, free.length - MAX_MOUNTED));
	const mounted = all.filter((other) => !dropped.includes(other));
	const order = [
		...state.order.filter((other) => !dropped.includes(other)),
		...(state.order.includes(app) ? [] : [app]),
	];
	if (dropped.length === 0) return { ...state, mounted, order };
	const hrefs = { ...state.hrefs };
	const openedFrom = { ...state.openedFrom };
	for (const gone of dropped) {
		delete hrefs[gone];
		delete openedFrom[gone];
	}
	// An app that was opened from a dropped one has nowhere to go back to there.
	for (const [app2, from] of Object.entries(openedFrom)) {
		if (from && dropped.includes(from)) delete openedFrom[app2 as AppId];
	}
	return { ...state, mounted, order, hrefs, openedFrom };
}

/** `list` with or without `app`; the same list when nothing changes. */
function withApp(list: AppId[], app: AppId, on: boolean): AppId[] {
	if (list.includes(app) === on) return list;
	return on ? [...list, app] : list.filter((other) => other !== app);
}

function withoutHref(state: PhoneState, app: AppId): PhoneState {
	if (!(app in state.hrefs)) return state;
	const hrefs = { ...state.hrefs };
	delete hrefs[app];
	return { ...state, hrefs };
}

export function phoneReducer(
	state: PhoneState,
	action: PhoneAction,
): PhoneState {
	switch (action.type) {
		case "open": {
			const { app, href, from } = action;
			const wasFront = state.front === app;
			let next = mount(state, app);
			next = { ...next, front: app };
			if (href !== undefined)
				next = { ...next, hrefs: { ...next.hrefs, [app]: href } };
			// not while the root would unmount a screen with unsaved work
			else if (wasFront && !state.blocking.includes(app))
				next = withoutHref(next, app);
			if (from !== undefined && from !== app)
				next = { ...next, openedFrom: { ...next.openedFrom, [app]: from } };
			return next;
		}
		case "front":
			return { ...mount(state, action.app), front: action.app };
		case "popToRoot":
			return withoutHref(state, action.app);
		case "keep": {
			const kept = withApp(state.kept, action.app, action.on);
			const blocking = withApp(
				state.blocking,
				action.app,
				action.on && action.blocks !== false,
			);
			if (kept === state.kept && blocking === state.blocking) return state;
			return { ...state, kept, blocking };
		}
		case "navigated":
			if (!state.mounted.includes(action.app)) return state;
			if (state.hrefs[action.app] === action.href) return state;
			return {
				...state,
				hrefs: { ...state.hrefs, [action.app]: action.href },
			};
		case "library":
			if (state.front === "library")
				return { ...state, front: state.beforeLibrary, beforeLibrary: null };
			return {
				...state,
				front: "library",
				beforeLibrary: state.front === null ? null : state.front,
			};
		case "back": {
			const from = state.openedFrom[action.app];
			const other =
				from && state.mounted.includes(from)
					? from
					: [...state.mounted].reverse().find((app) => app !== action.app);
			if (!other) return { ...state, front: "library", beforeLibrary: null };
			return { ...mount(state, other), front: other };
		}
	}
}

/** Where an href opens on the phone: the app that owns the page, at that href. Null for anything that is not an available page. */
export function targetOfHref(
	href: string,
	available: ReadonlySet<string>,
): { app: AppId; href: string } | null {
	const match = matchPage(href);
	if (!match || !available.has(match.page.app)) return null;
	const app = appKeyOf(href, "phone");
	return app ? { app: app as AppId, href } : null;
}

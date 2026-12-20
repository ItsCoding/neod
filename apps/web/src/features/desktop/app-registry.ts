import {
	type AppRef,
	appRef,
	classifyUrl,
	type DesktopApp,
	type DesktopPrefs,
	type DesktopSources,
	type IconRef,
	type OpenIn,
	type ServiceApp,
	type UrlContext,
} from "@neo/shared";
import { ICON_NAMES, type IconName } from "@/components/icons";
import { serviceTitleOf } from "@/features/services/titles";
import type { AppDef, AppTone } from "./registry";

/**
 * The app registry (spec 6, 9.4, 9.5): one list that the launcher and the App Drawer both read. It merges the built-in
 * apps, the gateway's routes, the detected links (public names, direct ports), the owner's custom apps and the owner's
 * renames and icon choices (`DesktopPrefs.overrides`). Pure: the queries live in the caller.
 */

export type RegistryGroup = "neo" | "services" | "links" | "mine";
export const GROUP_ORDER: readonly RegistryGroup[] = [
	"neo",
	"services",
	"links",
	"mine",
];
export const GROUP_TITLES: Record<RegistryGroup, string> = {
	neo: "neod",
	services: "Services",
	links: "Links",
	mine: "My apps",
};

/** How an app starts: in a window of the desktop, in a real browser tab, or not at all (the address is refused now). */
export type OpenHow =
	| { how: "window"; service: ServiceApp }
	| { how: "tab"; url: string }
	/** `path`: the stored path, query and fragment of a shortcut to a page of an app of neo (default `/`). */
	| { how: "tab-service"; service: ServiceApp; path?: string }
	| { how: "builtin"; def: AppDef }
	| { how: "refused"; reason: string };

export type RegistryEntry = {
	ref: AppRef;
	kind: "builtin" | "service" | "public" | "direct" | "custom";
	group: RegistryGroup;
	/** With the owner's rename. */
	title: string;
	baseTitle: string;
	icon: IconName;
	/** The icon before the owner changed it. */
	baseIcon: IconName;
	/** The app's own icon (a same-origin picture) when it is shown instead of `icon`; undefined: `icon` is shown. */
	iconUrl?: string | undefined;
	/** The app has an icon of its own that the owner could use (shown or not): the Customize dialog offers it. */
	hasOwnIcon?: boolean;
	tone: AppTone;
	/** Search terms. */
	kw: string;
	/** A short caption: the host the app lives at. */
	sub?: string;
	/** The owner hid it (detected apps only). */
	hidden: boolean;
	open: OpenHow;
	/** `tab`: a gateway app that starts in a real browser tab (the owner's choice); `window` otherwise. */
	openIn?: OpenIn;
	/** Detected, not built in and not custom: can be hidden. */
	detected: boolean;
	custom?: DesktopApp;
	service?: ServiceApp;
	def?: AppDef;
};

export type RegistryInput = {
	/** The built-in apps of the features this host has (`appsFor`). */
	apps: readonly AppDef[];
	/** The gateway's routes; undefined while unknown. */
	services?: readonly ServiceApp[] | undefined;
	sources?: DesktopSources | undefined;
	/** The owner's custom apps; undefined while unknown. */
	custom?: readonly DesktopApp[] | undefined;
	prefs: DesktopPrefs;
	/** The zone, the panel's names and the routes: what `classifyUrl` needs to read an address. */
	url: UrlContext;
};

const ICON_SET = new Set<string>(ICON_NAMES);

/** An icon choice as an icon of the set; anything the set lacks (and the favicon, which is a picture) falls back. */
export function iconOf(
	choice: IconRef | undefined,
	fallback: IconName,
): IconName {
	return choice?.kind === "builtin" && ICON_SET.has(choice.name)
		? (choice.name as IconName)
		: fallback;
}

/**
 * The icon an app shows (milestone AI): the owner's explicit built-in choice always wins; otherwise the app's own icon, as
 * the server found it (a same-origin picture, `url`), or the built-in icon a `neo.icon` label of the stack asked for; and
 * the app's usual built-in icon (`fallback`, the globe for most) where there is none. `url` is dropped by the view when the
 * picture does not load, which falls back to `icon`.
 */
export function resolveIcon(
	choice: IconRef | undefined,
	service: ServiceApp | undefined,
	fallback: IconName,
): { icon: IconName; iconUrl: string | undefined } {
	if (choice?.kind === "builtin" && ICON_SET.has(choice.name))
		return { icon: choice.name as IconName, iconUrl: undefined };
	const asked = service?.iconName;
	if (asked && ICON_SET.has(asked))
		return { icon: asked as IconName, iconUrl: undefined };
	return { icon: fallback, iconUrl: service?.iconUrl ?? undefined };
}

const hostOf = (url: string): string => {
	try {
		return new URL(url).host;
	} catch {
		return "";
	}
};

/**
 * "Open in: Browser tab" (milestone AI): an app that would start in a window of the desktop starts in a real tab at its
 * gateway address instead (with a ticket when it is desktop-only). Everything else is as it was.
 */
export function inTab(open: OpenHow, openIn: OpenIn): OpenHow {
	return openIn === "tab" && open.how === "window"
		? { how: "tab-service", service: open.service }
		: open;
}

/** Whether the owner chose a browser tab for the gateway route `routeId` (as a service, or as the route of a custom app). */
export function wantsTab(
	prefs: DesktopPrefs,
	routeId: string,
	custom: readonly DesktopApp[] | undefined,
): boolean {
	if (prefs.overrides[appRef.service(routeId) as AppRef]?.openIn === "tab")
		return true;
	const app = custom?.find((c) => c.route?.routeId === routeId);
	return app
		? prefs.overrides[appRef.custom(app.id) as AppRef]?.openIn === "tab"
		: false;
}

/** The gateway route whose icon an entry shows: a service's own, or the route a custom app is routed through. */
export const iconRouteOf = (entry: RegistryEntry): string | undefined =>
	entry.service?.routeId ?? entry.custom?.route?.routeId;

/** What starting a custom app does, read from its address now (it was classified once on save, and is again on every open). */
export function customOpen(
	app: DesktopApp,
	services: readonly ServiceApp[],
	ctx: UrlContext,
): OpenHow {
	if (app.route) {
		const service = services.find((s) => s.routeId === app.route?.routeId);
		if (service) {
			return { how: "window", service: { ...service, title: app.title } };
		}
		// The route is not known (the list has not loaded, or the gateway is off): the address itself opens in a tab.
	}
	const cls = classifyUrl(app.url, ctx);
	switch (cls.kind) {
		case "service": {
			const service = services.find((s) => s.routeId === cls.routeId);
			if (!service)
				return { how: "refused", reason: "That app of neod is gone." };
			// A window starts at the app's root. A shortcut to a page keeps its path, so it opens in a tab at that page.
			if (cls.path !== "/" && cls.path !== "")
				return { how: "tab-service", service, path: cls.path };
			return { how: "window", service };
		}
		case "lan":
		case "external":
			return { how: "tab", url: cls.url };
		case "panel":
			return { how: "refused", reason: "That is neod itself." };
		case "refused":
			return { how: "refused", reason: cls.message };
	}
}

export function buildRegistry(input: RegistryInput): RegistryEntry[] {
	const { prefs } = input;
	const services = input.services ?? [];
	const out: RegistryEntry[] = [];
	const override = (ref: AppRef) => prefs.overrides[ref];

	for (const def of input.apps) {
		if (def.hidden) continue;
		const ref = appRef.builtin(def.id) as AppRef;
		const o = override(ref);
		out.push({
			ref,
			kind: "builtin",
			group: "neo",
			title: o?.title ?? def.title,
			baseTitle: def.title,
			icon: iconOf(o?.icon, def.icon),
			baseIcon: def.icon,
			tone: def.tone,
			kw: def.kw ?? "",
			sub: def.single ? undefined : "New window",
			hidden: false,
			open: { how: "builtin", def },
			detected: false,
			def,
		});
	}

	// A routed custom app has a route of its own in the list: it shows up once, as the custom app.
	const customRoutes = new Set(
		(input.custom ?? []).flatMap((c) => (c.route ? [c.route.routeId] : [])),
	);
	for (const service of services) {
		if (customRoutes.has(service.routeId)) continue;
		const ref = appRef.service(service.routeId) as AppRef;
		const o = override(ref);
		const serviceIcon: IconName =
			service.owner.kind === "machine" ? "monitor" : "globe";
		const shown = resolveIcon(o?.icon, service, serviceIcon);
		out.push({
			ref,
			kind: "service",
			group: "services",
			title: o?.title ?? serviceTitleOf(service, services),
			baseTitle: serviceTitleOf(service, services),
			icon: shown.icon,
			baseIcon: serviceIcon,
			iconUrl: shown.iconUrl,
			hasOwnIcon: Boolean(service.iconUrl),
			tone: "teal",
			kw: `${service.label} ${service.owner.kind} app web`,
			sub: o?.openIn === "tab" ? "Opens in a tab" : hostOf(service.origin),
			hidden: o?.hidden === true,
			open: inTab({ how: "window", service }, o?.openIn ?? "window"),
			openIn: o?.openIn === "tab" ? "tab" : "window",
			detected: true,
			service,
		});
	}

	for (const name of input.sources?.publicNames ?? []) {
		if (!name.enabled) continue;
		const ref = appRef.publicName(name.id) as AppRef;
		const o = override(ref);
		out.push({
			ref,
			kind: "public",
			group: "links",
			title: o?.title ?? name.hostname,
			baseTitle: name.hostname,
			icon: iconOf(o?.icon, "cloud"),
			baseIcon: "cloud",
			tone: "orange",
			kw: `${name.stack} ${name.service} public cloudflare link`,
			sub: "Opens in a tab",
			hidden: o?.hidden === true,
			open: { how: "tab", url: name.url },
			detected: true,
		});
	}
	for (const port of input.sources?.direct ?? []) {
		if (!port.url) continue;
		const ref = appRef.direct(port.stackId) as AppRef;
		const o = override(ref);
		out.push({
			ref,
			kind: "direct",
			group: "links",
			title: o?.title ?? `${port.stack} :${port.hostPort}`,
			baseTitle: `${port.stack} :${port.hostPort}`,
			icon: iconOf(o?.icon, "link"),
			baseIcon: "link",
			tone: "gray",
			kw: `${port.stack} ${port.service} direct port lan link`,
			sub: "Opens in a tab",
			hidden: o?.hidden === true,
			open: { how: "tab", url: port.url },
			detected: true,
		});
	}

	for (const app of input.custom ?? []) {
		const ref = appRef.custom(app.id) as AppRef;
		const openIn = override(ref)?.openIn ?? "window";
		const open = inTab(customOpen(app, services, input.url), openIn);
		// A routed app has a service in the list, and with it the icon the server found; an unrouted link has none.
		const own =
			open.how === "window" || open.how === "tab-service"
				? open.service
				: undefined;
		const shown = resolveIcon(app.icon, own, "globe");
		out.push({
			ref,
			kind: "custom",
			group: "mine",
			title: app.title,
			baseTitle: app.title,
			icon: shown.icon,
			baseIcon: "globe",
			iconUrl: shown.iconUrl,
			hasOwnIcon: Boolean(own?.iconUrl),
			tone: "purple",
			kw: `${hostOf(app.url)} custom link`,
			sub:
				open.how === "window"
					? hostOf(open.service.origin)
					: open.how === "refused"
						? "Cannot be opened"
						: "Opens in a tab",
			hidden: false,
			open,
			openIn: open.how === "tab-service" && openIn === "tab" ? "tab" : "window",
			detected: false,
			custom: app,
			service:
				open.how === "window" || open.how === "tab-service"
					? open.service
					: undefined,
		});
	}
	return out;
}

/**
 * The refs the registry can resolve now, and which source families are loaded. A ref of a family that has loaded and is
 * not known is dangling (a stack or route that was deleted since): it is dropped on read. A ref of a family that has not
 * loaded yet, and every `builtin:` ref (its feature may be off on this host), is kept.
 */
export function danglingRefs(
	refs: Iterable<AppRef>,
	entries: readonly RegistryEntry[],
	loaded: { services: boolean; sources: boolean; custom: boolean },
	/** Refs that exist but are not offered (a public name that is switched off). */
	alsoKnown: readonly AppRef[] = [],
): Set<AppRef> {
	const known = new Set<AppRef>([...entries.map((e) => e.ref), ...alsoKnown]);
	const dangling = new Set<AppRef>();
	for (const ref of refs) {
		if (known.has(ref)) continue;
		const family = ref.slice(0, ref.indexOf(":"));
		if (
			(family === "svc" && loaded.services) ||
			((family === "pub" || family === "direct") && loaded.sources) ||
			(family === "app" && loaded.custom)
		)
			dangling.add(ref);
	}
	return dangling;
}

/** Every ref the owner's arrangement mentions. */
export function placedRefs(prefs: DesktopPrefs): AppRef[] {
	const { placement, overrides } = prefs;
	return [
		...placement.dock,
		...placement.desktop.map((d) => d.ref),
		...placement.drawer.order,
		...placement.drawer.folders.flatMap((f) => f.refs),
		...(Object.keys(overrides) as AppRef[]),
	];
}

/** The preferences without the given refs anywhere (empty folders stay: the owner made them). */
export function withoutRefs(
	prefs: DesktopPrefs,
	drop: ReadonlySet<AppRef>,
): DesktopPrefs {
	if (drop.size === 0) return prefs;
	const keep = (ref: AppRef) => !drop.has(ref);
	return {
		...prefs,
		placement: {
			dock: prefs.placement.dock.filter(keep),
			desktop: prefs.placement.desktop.filter((d) => keep(d.ref)),
			drawer: {
				order: prefs.placement.drawer.order.filter(keep),
				folders: prefs.placement.drawer.folders.map((f) => ({
					...f,
					refs: f.refs.filter(keep),
				})),
			},
		},
		overrides: Object.fromEntries(
			Object.entries(prefs.overrides).filter(([ref]) => keep(ref as AppRef)),
		) as DesktopPrefs["overrides"],
	};
}

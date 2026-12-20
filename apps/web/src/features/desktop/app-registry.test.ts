import {
	type AppRef,
	type DesktopApp,
	type DesktopPrefs,
	type DesktopSources,
	defaultDesktopPrefs,
	type ServiceApp,
	type UrlContext,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	buildRegistry,
	customOpen,
	danglingRefs,
	iconOf,
	inTab,
	placedRefs,
	resolveIcon,
	wantsTab,
	withoutRefs,
} from "./app-registry";
import { appsFor } from "./builtin-apps";

const FEATURES = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"desktop",
	"desktop.services",
] as const;
const apps = appsFor([...FEATURES]);

const svc = (over: Partial<ServiceApp> = {}): ServiceApp => ({
	routeId: "aaaaaaaaaaaa",
	label: "wiki",
	title: "Wiki",
	origin: "https://wiki.lab.example.test",
	owner: { kind: "stack", name: "wiki" },
	auth: "neo",
	frame: "ok",
	checkedAt: null,
	...over,
});
const WIKI = svc();
const BANK = svc({
	routeId: "bbbbbbbbbbbb",
	label: "bank",
	title: "Bank",
	origin: "https://bank.lab.example.test",
	frame: "unknown",
});
const NAS_ROUTE = svc({
	routeId: "cccccccccccc",
	label: "nas",
	title: "nas",
	origin: "https://nas.lab.example.test",
	owner: { kind: "app", name: "nas" },
});

const url = (over: Partial<UrlContext> = {}): UrlContext => ({
	zone: "lab.example.test",
	panelOrigins: ["https://neo.lab.example.test"],
	routes: [WIKI, BANK, NAS_ROUTE].map((s) => ({
		routeId: s.routeId,
		label: s.label,
	})),
	...over,
});

const custom = (over: Partial<DesktopApp> = {}): DesktopApp => ({
	id: "dddddddddddd",
	title: "Docs",
	url: "https://example.org/docs",
	icon: { kind: "builtin", name: "globe" },
	route: null,
	createdAt: 1,
	updatedAt: 1,
	...over,
});
const ROUTED = custom({
	id: "eeeeeeeeeeee",
	title: "Home NAS",
	url: "http://192.168.1.50:8123",
	route: {
		routeId: NAS_ROUTE.routeId,
		label: "nas",
		origin: NAS_ROUTE.origin,
		auth: "neo",
		access: { kind: "any" },
		tlsInsecure: false,
		ip: "192.168.1.50",
		port: 8123,
		scheme: "http",
		disabled: null,
	},
});

const SOURCES: DesktopSources = {
	publicNames: [
		{
			id: "pub-1",
			stack: "media",
			hostname: "media.example.test",
			url: "https://media.example.test",
			service: "web",
			enabled: true,
			access: "public",
		},
		{
			id: "pub-2",
			stack: "media",
			hostname: "off.example.test",
			url: "https://off.example.test",
			service: "web",
			enabled: false,
			access: "public",
		},
	],
	direct: [
		{
			stackId: "ffffffffffff",
			stack: "media",
			service: "web",
			hostPort: 8096,
			url: "http://192.168.1.2:8096",
		},
		{
			stackId: "gggggggggggg",
			stack: "blog",
			service: "web",
			hostPort: 8081,
			url: "",
		},
	],
	candidates: [],
};

const prefs = (over: Partial<DesktopPrefs> = {}): DesktopPrefs => ({
	...defaultDesktopPrefs(),
	...over,
});

const refs = (entries: { ref: string }[]) => entries.map((e) => e.ref);

describe("buildRegistry", () => {
	it("two routes of one owner are two apps titled '<owner> · <label>'; a single route keeps the plain title", () => {
		const second = svc({
			routeId: "cccccccccccc",
			label: "wiki-api",
			title: "Wiki",
		});
		const two = buildRegistry({
			apps,
			services: [WIKI, second],
			sources: SOURCES,
			custom: [],
			prefs: prefs(),
			url: url(),
		}).filter((e) => e.group === "services");
		expect(two.map((e) => e.ref)).toEqual([
			"svc:aaaaaaaaaaaa",
			"svc:cccccccccccc",
		]);
		expect(two.map((e) => e.title)).toEqual(["Wiki · wiki", "Wiki · wiki-api"]);

		const one = buildRegistry({
			apps,
			services: [WIKI],
			sources: SOURCES,
			custom: [],
			prefs: prefs(),
			url: url(),
		}).find((e) => e.group === "services");
		expect(one?.title).toBe("Wiki");
	});

	it("merges built-in apps, routes, detected links and custom apps, each in its group", () => {
		const entries = buildRegistry({
			apps,
			services: [WIKI, BANK, NAS_ROUTE],
			sources: SOURCES,
			custom: [custom(), ROUTED],
			prefs: prefs(),
			url: url(),
		});
		const by = (group: string) =>
			refs(entries.filter((e) => e.group === group));
		expect(by("neo")).toEqual([
			"builtin:home",
			"builtin:machines",
			"builtin:docker",
			"builtin:store",
			"builtin:terminal",
			"builtin:files",
			"builtin:browser",
			"builtin:settings",
			"builtin:disk",
			"builtin:drop",
		]);
		// the route of a routed custom app is that app, not a second entry
		expect(by("services")).toEqual(["svc:aaaaaaaaaaaa", "svc:bbbbbbbbbbbb"]);
		// a switched-off public name and a direct port without an address are not offered
		expect(by("links")).toEqual(["pub:pub-1", "direct:ffffffffffff"]);
		expect(by("mine")).toEqual(["app:dddddddddddd", "app:eeeeeeeeeeee"]);
	});

	it("never offers the hidden service-window app", () => {
		const entries = buildRegistry({
			apps,
			prefs: prefs(),
			url: url(),
		});
		expect(refs(entries)).not.toContain("builtin:service");
	});

	it("applies the owner's renames and icons, and keeps the original for 'use the default'", () => {
		const p = prefs({
			overrides: {
				"builtin:docker": {
					title: "Containers",
					icon: { kind: "builtin", name: "server" },
				},
				"svc:aaaaaaaaaaaa": { title: "Team wiki", hidden: true },
				"pub:pub-1": { icon: { kind: "builtin", name: "not-an-icon" } },
			},
		});
		const entries = buildRegistry({
			apps,
			services: [WIKI],
			sources: SOURCES,
			prefs: p,
			url: url(),
		});
		const docker = entries.find((e) => e.ref === "builtin:docker");
		expect(docker).toMatchObject({
			title: "Containers",
			baseTitle: "Docker",
			icon: "server",
			baseIcon: "layers",
		});
		const wiki = entries.find((e) => e.ref === "svc:aaaaaaaaaaaa");
		expect(wiki).toMatchObject({
			title: "Team wiki",
			baseTitle: "Wiki",
			hidden: true,
			detected: true,
		});
		// an icon the set does not have falls back to the default one
		expect(entries.find((e) => e.ref === "pub:pub-1")?.icon).toBe("cloud");
		// built-in apps cannot be hidden
		expect(docker?.hidden).toBe(false);
	});

	it("every route opens in a window, whatever the probe saw (FA)", () => {
		const entries = buildRegistry({
			apps,
			services: [WIKI, BANK],
			prefs: prefs(),
			url: url(),
		});
		expect(entries.find((e) => e.ref === "svc:aaaaaaaaaaaa")?.open.how).toBe(
			"window",
		);
		expect(entries.find((e) => e.ref === "svc:bbbbbbbbbbbb")).toMatchObject({
			open: { how: "window" },
			sub: "bank.lab.example.test",
		});
	});

	it("detected links always open in a tab", () => {
		const entries = buildRegistry({
			apps,
			sources: SOURCES,
			prefs: prefs(),
			url: url(),
		});
		expect(entries.find((e) => e.ref === "pub:pub-1")?.open).toEqual({
			how: "tab",
			url: "https://media.example.test",
		});
		expect(entries.find((e) => e.ref === "direct:ffffffffffff")?.open).toEqual({
			how: "tab",
			url: "http://192.168.1.2:8096",
		});
	});

	it("while the lists are unknown only the built-in apps are there", () => {
		const entries = buildRegistry({ apps, prefs: prefs(), url: url() });
		expect(new Set(entries.map((e) => e.group))).toEqual(new Set(["neo"]));
	});
});

describe("customOpen: the address is read again on every open", () => {
	const open = (
		app: DesktopApp,
		services = [WIKI, BANK, NAS_ROUTE],
		ctx = url(),
	) => customOpen(app, services, ctx);

	it("an external address opens in a tab and is never framed", () => {
		expect(open(custom())).toEqual({
			how: "tab",
			url: "https://example.org/docs",
		});
	});

	it("a home network address that is not routed opens in a tab", () => {
		expect(open(custom({ url: "http://192.168.1.50:8123" }))).toEqual({
			how: "tab",
			url: "http://192.168.1.50:8123/",
		});
	});

	it("a routed app opens its route in a window, under its own title", () => {
		const how = open(ROUTED);
		expect(how.how).toBe("window");
		if (how.how === "window") {
			expect(how.service.routeId).toBe(NAS_ROUTE.routeId);
			expect(how.service.title).toBe("Home NAS");
		}
	});

	it("a routed app whose route is not known yet falls back to its address in a tab", () => {
		expect(open(ROUTED, [])).toEqual({
			how: "tab",
			url: "http://192.168.1.50:8123/",
		});
	});

	it("an address under the zone is that route's app", () => {
		const how = open(custom({ url: "https://wiki.lab.example.test/" }));
		expect(how.how).toBe("window");
		// a stored page is not lost: a window starts at the root, so it opens in a tab at that page (R3 m8)
		const page = open(
			custom({ url: "https://wiki.lab.example.test/docs/start?q=1#top" }),
		);
		expect(page).toMatchObject({
			how: "tab-service",
			path: "/docs/start?q=1#top",
		});
		const unprobed = open(custom({ url: "https://bank.lab.example.test/" }));
		expect(unprobed.how).toBe("window");
		// a route that is gone is refused, not opened as a website
		expect(
			open(custom({ url: "https://gone.lab.example.test/" }), [WIKI]).how,
		).toBe("refused");
	});

	it("neod itself and hostile addresses are refused, whatever was stored", () => {
		for (const stored of [
			"https://neo.lab.example.test/",
			"http://127.0.0.1:8080/",
			"http://169.254.169.254/latest/meta-data",
			"http://100.100.100.200/",
			"http://localhost/",
			"http://[::1]/",
			"javascript:alert(1)",
			"data:text/html,x",
			"https://user:pw@example.org/",
			"https://wiki.lab.example.test@evil.test/",
			"http://127.0.0.1.nip.io/",
			"http://wiki.lab.example.test:8443/",
			"http://wiki.lab.example.test/",
		]) {
			const how = open(custom({ url: stored }));
			expect(how.how, stored).toBe("refused");
		}
	});

	it("the panel's published name is neod itself too", () => {
		const ctx = url({
			panelOrigins: [
				"https://neo.lab.example.test",
				"https://panel.example.test",
			],
		});
		expect(
			open(custom({ url: "https://panel.example.test/" }), [], ctx).how,
		).toBe("refused");
	});
});

describe("iconOf", () => {
	it("takes a built-in name of the set, anything else is the fallback", () => {
		expect(iconOf({ kind: "builtin", name: "server" }, "globe")).toBe("server");
		expect(iconOf({ kind: "builtin", name: "nope" }, "globe")).toBe("globe");
		// the favicon is a picture, not a glyph of the set (`resolveIcon` handles it)
		expect(iconOf({ kind: "favicon" }, "globe")).toBe("globe");
		expect(iconOf(undefined, "cloud")).toBe("cloud");
	});
});

const ICON_URL = "/api/desktop/icon/aaaaaaaaaaaa?v=0123456789ab";
const NAS_ICON_URL = "/api/desktop/icon/cccccccccccc?v=ba9876543210";

describe("the app's own icon (milestone AI)", () => {
	const wiki = (over: Partial<ServiceApp> = {}) =>
		svc({ iconUrl: ICON_URL, ...over });
	const base = (over: Partial<Parameters<typeof buildRegistry>[0]> = {}) => ({
		apps,
		prefs: prefs(),
		url: url(),
		...over,
	});
	const entryOf = (ref: string, input: Parameters<typeof buildRegistry>[0]) =>
		buildRegistry(input).find((e) => e.ref === ref);

	it("resolveIcon: an explicit built-in choice wins; then the label's icon; then the picture; then the usual glyph", () => {
		const s = wiki();
		expect(
			resolveIcon({ kind: "builtin", name: "server" }, s, "globe"),
		).toEqual({ icon: "server", iconUrl: undefined });
		expect(resolveIcon({ kind: "favicon" }, s, "globe")).toEqual({
			icon: "globe",
			iconUrl: ICON_URL,
		});
		expect(resolveIcon(undefined, s, "monitor")).toEqual({
			icon: "monitor",
			iconUrl: ICON_URL,
		});
		expect(
			resolveIcon(undefined, wiki({ iconName: "server" }), "globe"),
		).toEqual({ icon: "server", iconUrl: undefined });
		// a label that names an icon the set lacks is ignored
		expect(resolveIcon(undefined, wiki({ iconName: "nope" }), "globe")).toEqual(
			{ icon: "globe", iconUrl: ICON_URL },
		);
		// nothing found (null) or not looked at (absent): the usual glyph
		for (const none of [svc({ iconUrl: null }), svc(), undefined])
			expect(resolveIcon(undefined, none, "globe")).toEqual({
				icon: "globe",
				iconUrl: undefined,
			});
	});

	it("a service shows its picture by default and the glyph where it has none", () => {
		const entries = buildRegistry(
			base({ services: [wiki(), svc({ ...BANK, iconUrl: null })] }),
		);
		const w = entries.find((e) => e.ref === "svc:aaaaaaaaaaaa");
		const b = entries.find((e) => e.ref === "svc:bbbbbbbbbbbb");
		expect(w).toMatchObject({
			icon: "globe",
			iconUrl: ICON_URL,
			hasOwnIcon: true,
		});
		expect(b).toMatchObject({ icon: "globe", hasOwnIcon: false });
		expect(b?.iconUrl).toBeUndefined();
	});

	it("the owner's built-in choice for a service wins over its picture, and the picture stays on offer", () => {
		const e = entryOf(
			"svc:aaaaaaaaaaaa",
			base({
				services: [wiki()],
				prefs: prefs({
					overrides: {
						"svc:aaaaaaaaaaaa": { icon: { kind: "builtin", name: "database" } },
					},
				}),
			}),
		);
		expect(e).toMatchObject({ icon: "database", hasOwnIcon: true });
		expect(e?.iconUrl).toBeUndefined();
	});

	it("a machine without a picture keeps its monitor", () => {
		const e = entryOf(
			"svc:aaaaaaaaaaaa",
			base({
				services: [
					svc({ owner: { kind: "machine", name: "dev-box" }, iconUrl: null }),
				],
			}),
		);
		expect(e).toMatchObject({ icon: "monitor" });
	});

	it("a routed custom app with the favicon marker shows the picture of its route", () => {
		const nas = svc({ ...NAS_ROUTE, iconUrl: NAS_ICON_URL });
		const e = entryOf(
			"app:eeeeeeeeeeee",
			base({
				services: [nas],
				custom: [{ ...ROUTED, icon: { kind: "favicon" } }],
			}),
		);
		expect(e).toMatchObject({
			icon: "globe",
			iconUrl: NAS_ICON_URL,
			hasOwnIcon: true,
		});
	});

	it("a stored globe is the owner's choice (migration 0022 rewrote the old default): it wins over the picture", () => {
		const nas = svc({ ...NAS_ROUTE, iconUrl: NAS_ICON_URL });
		const e = entryOf(
			"app:eeeeeeeeeeee",
			base({ services: [nas], custom: [ROUTED] }),
		);
		expect(e).toMatchObject({ icon: "globe", hasOwnIcon: true });
		expect(e?.iconUrl).toBeUndefined();
	});

	it("a custom app that chose another built-in icon keeps it", () => {
		const nas = svc({ ...NAS_ROUTE, iconUrl: NAS_ICON_URL });
		const e = entryOf(
			"app:eeeeeeeeeeee",
			base({
				services: [nas],
				custom: [{ ...ROUTED, icon: { kind: "builtin", name: "server" } }],
			}),
		);
		expect(e).toMatchObject({ icon: "server" });
		expect(e?.iconUrl).toBeUndefined();
	});

	it("a link that is not routed has no picture to find: the globe", () => {
		const e = entryOf(
			"app:dddddddddddd",
			base({ custom: [custom({ icon: { kind: "favicon" } })] }),
		);
		expect(e).toMatchObject({ icon: "globe", hasOwnIcon: false });
		expect(e?.iconUrl).toBeUndefined();
	});
});

describe("Open in: Desktop window | Browser tab (milestone AI)", () => {
	const input = (over: Partial<Parameters<typeof buildRegistry>[0]> = {}) => ({
		apps,
		services: [WIKI, NAS_ROUTE],
		prefs: prefs(),
		url: url(),
		...over,
	});
	const entry = (ref: string, over: Parameters<typeof buildRegistry>[0]) =>
		buildRegistry(over).find((e) => e.ref === ref);

	it("the default is a window, for services and routed custom apps, and data without the setting loads as that", () => {
		const e = entry(
			"svc:aaaaaaaaaaaa",
			input({
				prefs: prefs({
					overrides: { "svc:aaaaaaaaaaaa": { title: "Notes" } },
				}),
			}),
		);
		expect(e?.open.how).toBe("window");
		expect(e?.openIn).toBe("window");
		const nas = entry("app:eeeeeeeeeeee", input({ custom: [ROUTED] }));
		expect(nas?.open.how).toBe("window");
		expect(nas?.openIn).toBe("window");
	});

	it("a service whose override says tab starts in a tab of its gateway address (the ticket flow), with no window", () => {
		const e = entry(
			"svc:aaaaaaaaaaaa",
			input({
				prefs: prefs({
					overrides: { "svc:aaaaaaaaaaaa": { openIn: "tab" } },
				}),
			}),
		);
		expect(e?.open).toEqual({ how: "tab-service", service: WIKI });
		expect(e?.openIn).toBe("tab");
		expect(e?.sub).toBe("Opens in a tab");
		// another service is untouched
		expect(
			entry(
				"svc:cccccccccccc",
				input({
					prefs: prefs({
						overrides: { "svc:aaaaaaaaaaaa": { openIn: "tab" } },
					}),
				}),
			)?.open.how,
		).toBe("window");
	});

	it("a routed custom app follows the override of its own ref", () => {
		const e = entry(
			"app:eeeeeeeeeeee",
			input({
				custom: [ROUTED],
				prefs: prefs({
					overrides: { "app:eeeeeeeeeeee": { openIn: "tab" } },
				}),
			}),
		);
		expect(e?.open.how).toBe("tab-service");
		expect(e?.openIn).toBe("tab");
		// it still carries its service (icon, window lookup)
		expect(e?.service?.routeId).toBe(NAS_ROUTE.routeId);
	});

	it("a link, which always opens in a tab, and a refused address are not changed by the setting", () => {
		const link = entry(
			"app:dddddddddddd",
			input({
				custom: [custom()],
				prefs: prefs({
					overrides: { "app:dddddddddddd": { openIn: "tab" } },
				}),
			}),
		);
		expect(link?.open.how).toBe("tab");
		expect(link?.openIn).toBe("window");
	});

	it("inTab and wantsTab", () => {
		expect(inTab({ how: "window", service: WIKI }, "window").how).toBe(
			"window",
		);
		expect(inTab({ how: "window", service: WIKI }, "tab").how).toBe(
			"tab-service",
		);
		expect(inTab({ how: "tab", url: "https://x.test" }, "tab").how).toBe("tab");
		const tabbed = prefs({
			overrides: {
				"svc:aaaaaaaaaaaa": { openIn: "tab" },
				"app:eeeeeeeeeeee": { openIn: "tab" },
			},
		});
		expect(wantsTab(tabbed, "aaaaaaaaaaaa", undefined)).toBe(true);
		expect(wantsTab(tabbed, "bbbbbbbbbbbb", undefined)).toBe(false);
		// the route of a custom app counts through the app's ref
		expect(wantsTab(tabbed, NAS_ROUTE.routeId, [ROUTED])).toBe(true);
		expect(wantsTab(tabbed, NAS_ROUTE.routeId, [])).toBe(false);
		expect(wantsTab(prefs(), "aaaaaaaaaaaa", [ROUTED])).toBe(false);
	});
});

describe("dangling refs", () => {
	const placed = prefs({
		placement: {
			dock: [
				"builtin:machines",
				"builtin:files",
				"svc:zzzzzzzzzzzz",
				"app:dddddddddddd",
				"pub:pub-2",
				"pub:gone",
				"direct:nnnnnnnnnnnn",
			] as AppRef[],
			desktop: [{ ref: "svc:yyyyyyyyyyyy" as AppRef, col: 0, row: 0 }],
			drawer: {
				order: ["svc:zzzzzzzzzzzz"] as AppRef[],
				folders: [
					{
						id: "f1",
						title: "Tools",
						refs: ["app:dddddddddddd", "svc:xxxxxxxxxxxx"] as AppRef[],
					},
				],
			},
		},
		overrides: { "svc:wwwwwwwwwwww": { title: "x" } } as never,
	});
	const entries = buildRegistry({
		apps,
		services: [WIKI],
		sources: SOURCES,
		custom: [custom()],
		prefs: placed,
		url: url(),
	});
	const all = { services: true, sources: true, custom: true };

	it("lists every ref the arrangement mentions", () => {
		expect(placedRefs(placed)).toContain("svc:wwwwwwwwwwww");
		expect(placedRefs(placed)).toContain("svc:xxxxxxxxxxxx");
	});

	it("drops refs of a list that has loaded and no longer has them", () => {
		const gone = danglingRefs(placedRefs(placed), entries, all, [
			"pub:pub-2" as AppRef,
		]);
		expect([...gone].sort()).toEqual(
			[
				"direct:nnnnnnnnnnnn",
				"pub:gone",
				"svc:wwwwwwwwwwww",
				"svc:xxxxxxxxxxxx",
				"svc:yyyyyyyyyyyy",
				"svc:zzzzzzzzzzzz",
			].sort(),
		);
	});

	it("keeps refs whose list has not answered, built-in refs (the feature may be off) and refs that merely are not offered", () => {
		const gone = danglingRefs(placedRefs(placed), entries, {
			services: false,
			sources: false,
			custom: false,
		});
		expect(gone.size).toBe(0);
		const some = danglingRefs(placedRefs(placed), entries, all);
		expect(some.has("builtin:files" as AppRef)).toBe(false);
		// pub:pub-2 is a switched-off name: it exists, it is just not offered
		const known = danglingRefs(placedRefs(placed), entries, all, [
			"pub:pub-2" as AppRef,
		]);
		expect(known.has("pub:pub-2" as AppRef)).toBe(false);
		expect(some.has("pub:pub-2" as AppRef)).toBe(true);
	});

	it("withoutRefs removes them from every place and leaves the rest (folders stay, even empty)", () => {
		const gone = danglingRefs(placedRefs(placed), entries, all, [
			"pub:pub-2" as AppRef,
		]);
		const clean = withoutRefs(placed, gone);
		expect(clean.placement.dock).toEqual([
			"builtin:machines",
			"builtin:files",
			"app:dddddddddddd",
			"pub:pub-2",
		]);
		expect(clean.placement.desktop).toEqual([]);
		expect(clean.placement.drawer.order).toEqual([]);
		expect(clean.placement.drawer.folders).toEqual([
			{ id: "f1", title: "Tools", refs: ["app:dddddddddddd"] },
		]);
		expect(clean.overrides).toEqual({});
		// nothing to drop is the same object
		expect(withoutRefs(placed, new Set())).toBe(placed);
	});
});

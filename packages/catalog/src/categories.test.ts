import { readFileSync } from "node:fs";
import { STORE_CATEGORIES } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	appCategoryOf,
	CATEGORY_TABLES,
	DESKTOP_EXCEPTIONS,
	storeCategoryOf,
} from "./categories.js";

// `coolify-headers.json`: the category and tags of every one of the 405 templates of Coolify's catalog (commit 2b40c3a of
// 2026-12-16) that neo converts. The mapping is checked against that real list, not against a made-up one.
const SNAPSHOT = JSON.parse(
	readFileSync(
		new URL("../test-fixtures/coolify-headers.json", import.meta.url),
		"utf8",
	),
) as { appId: string; category: string; tags: string[] }[];

const IDS: string[] = STORE_CATEGORIES.map((c) => c.id);

/** An app of one service; `port` null is an app without a web page. */
function app(
	appId: string,
	o: {
		name?: string;
		category?: string;
		tags?: string[];
		image?: string;
		port?: number | null;
		desktop?: true;
	} = {},
) {
	const port = o.port === undefined ? 80 : o.port;
	return appCategoryOf({
		appId,
		name: o.name ?? appId,
		category: o.category ?? "",
		tags: o.tags ?? [],
		services: [{ name: "web", image: o.image ?? "acme/app", ports: [] }],
		web: port === null ? null : { service: "web", port },
		...(o.desktop ? { desktop: true as const } : {}),
	});
}

describe("storeCategoryOf", () => {
	test("every table entry leads to a category the store has, and `other` is never named", () => {
		for (const table of Object.values(CATEGORY_TABLES))
			for (const [from, to] of Object.entries(table)) {
				expect(IDS, `${from} -> ${to}`).toContain(to);
				expect(to).not.toBe("other");
				// keys are looked up in lower case, without space
				expect(from).toBe(from.trim().toLowerCase());
			}
		expect(new Set(IDS).size).toBe(IDS.length);
		expect(IDS.at(-1)).toBe("other");
	});

	test("the template's category decides, in any case; a list takes the first one that is known", () => {
		expect(storeCategoryOf("productivity", [])).toBe("productivity");
		expect(storeCategoryOf("Mail", ["vpn"])).toBe("communication");
		expect(storeCategoryOf("RSS", [])).toBe("productivity");
		expect(storeCategoryOf("devtools", ["database"])).toBe("developer");
		expect(storeCategoryOf("database,observability,developer-tools", [])).toBe(
			"data",
		);
		expect(storeCategoryOf("nonsense,cms", [])).toBe("websites");
	});

	test("without a known category the tags decide, the first known one; else other", () => {
		expect(storeCategoryOf("", ["reader", "ebooks", "backup"])).toBe("music");
		expect(storeCategoryOf("  ", ["backup", "database"])).toBe("backup");
		expect(storeCategoryOf("brand-new", ["Budgeting"])).toBe("finance");
		expect(storeCategoryOf("brand-new", ["zzz"])).toBe("other");
		expect(storeCategoryOf("", [])).toBe("other");
	});

	test.each([
		["media", [], "photos"],
		["media", ["audiobooks"], "music"],
		["media", ["torrent"], "downloads"],
		["storage", ["backup"], "backup"],
		["security", ["dns"], "networking"],
		["monitoring", ["web-analytics"], "analytics"],
		["productivity", ["notes"], "documents"],
		["life", ["budgeting"], "finance"],
		["ai", ["notes"], "ai"],
		["developer", ["dns"], "developer"],
	])("%s with %j is %s: a tag splits some categories", (category, tags, to) => {
		expect(storeCategoryOf(category, tags)).toBe(to);
	});

	test("the real catalog: every app lands in exactly one store category, and `other` stays small", () => {
		expect(SNAPSHOT.length).toBeGreaterThan(300);
		const by = new Map<string, string[]>();
		for (const { appId, category, tags } of SNAPSHOT) {
			const id = appCategoryOf({
				appId,
				name: appId,
				category,
				tags,
				services: [],
				web: null,
			});
			expect(IDS, appId).toContain(id);
			by.set(id, [...(by.get(id) ?? []), appId]);
		}
		// exactly one: every app is in the lists once
		expect([...by.values()].reduce((n, apps) => n + apps.length, 0)).toBe(
			SNAPSHOT.length,
		);
		expect((by.get("other") ?? []).length).toBeLessThan(SNAPSHOT.length * 0.05);
	});
});

describe("appCategoryOf", () => {
	test.each([
		["webtop", { image: "lscr.io/linuxserver/webtop:latest", port: 3000 }],
		["chrome", { image: "kasmweb/chrome:1.16.0", port: 6901 }],
		["edge", { image: "docker.io/kasmweb/edge:1.16.0" }],
		[
			"firefox",
			{
				image: "lscr.io/linuxserver/firefox:latest",
				port: 3000,
				category: "productivity",
			},
		],
		["plain", { desktop: true as const }],
		["my-webtop-ubuntu", {}],
	])("%s is a desktop app", (appId, o) => {
		expect(app(appId, o)).toBe("desktop");
	});

	test("a LinuxServer image on another port is no desktop", () => {
		expect(
			app("sonarr", { image: "lscr.io/linuxserver/sonarr", port: 8989 }),
		).not.toBe("desktop");
	});

	test("the exceptions are web apps, whatever their port says", () => {
		for (const id of DESKTOP_EXCEPTIONS)
			expect(
				app(id, {
					image: `lscr.io/linuxserver/${id}:latest`,
					port: 3000,
					desktop: true,
				}),
				id,
			).not.toBe("desktop");
		expect(
			app("wikijs", {
				image: "lscr.io/linuxserver/wikijs:latest",
				port: 3000,
				category: "documentation",
				desktop: true,
			}),
		).toBe("documents");
	});

	// apps of the public catalogs that carry the mark and are no desktop: what their template says decides
	test.each([
		[
			"emulatorjs",
			{
				image: "lscr.io/linuxserver/emulatorjs:1.9.2",
				category: "gaming",
				desktop: true as const,
			},
			"life",
		],
		// an image with a variable in it cannot be read, so it is marked as a precaution
		[
			"invidious",
			{
				image: "quay.io/invidious/invidious${CAP_VERSION}",
				port: 3000,
				desktop: true as const,
			},
			"other",
		],
		["openvpn-as", { port: null, desktop: true as const }, "other"],
	])("%s is not on the desktop shelf", (appId, o, category) => {
		expect(app(appId, o)).toBe(category);
	});

	test.each([
		["minecraft", { category: "games" }],
		["palworld", { category: "games" }],
		["terraria-server", {}],
		["pterodactyl-panel", { category: "media" }],
		["ase", { name: "ARK Survival Ascended" }],
		["cs", { name: "Counter-Strike 2" }],
		["x", { tags: ["Game Server"] }],
		["y", { category: "game-server" }],
		["z", { category: "media,game_servers" }],
	])("%s is a game server", (appId, o) => {
		expect(app(appId, o)).toBe("games");
	});

	test("a game library or emulator is no game server", () => {
		expect(
			app("romm", { name: "RomM", category: "gaming", tags: ["emulation"] }),
		).toBe("life");
		// `ark` is a word, not a part of one
		expect(app("markdown")).not.toBe("games");
		expect(app("counter", { name: "Strike Counter" })).not.toBe("games");
	});
});

// The sanity pass over the real catalogs: appId, category and tags as the preselected template has them.
describe("apps the templates say too little about", () => {
	test.each([
		["radarr", "media,utilities", "downloads"],
		["sonarr", "media,utilities", "downloads"],
		["prowlarr", "media,utilities", "downloads"],
		["lidarr", "media,music", "downloads"],
		["qbittorrent", "utilities", "downloads"],
		["transmission", "utilities", "downloads"],
		["transmission-vpn", "utilities,security", "downloads"],
		["metube", "media", "downloads"],
		["nzbget", "Media", "downloads"],
		["audiobookshelf", "Media", "music"],
		["navidrome", "media,music", "music"],
		["calibre-web", "Media", "music"],
		["calibre", "Media", "music"],
		["dokuwiki", "media", "documents"],
		["wiki-js", "media", "documents"],
		["stalwart-mail", "media,network,utilities", "communication"],
	])("%s (%s) is in %s", (appId, category, to) => {
		expect(app(appId, { category })).toBe(to);
	});

	test("every app of the list is in its category, under its plain appId", () => {
		for (const [appId, to] of Object.entries(CATEGORY_TABLES.BY_APP))
			expect(app(appId, { category: "media" }), appId).toBe(to);
	});
});

test("covers the imported stores and ignores inherited property names", () => {
	for (const [raw, expected] of Object.entries({
		files: "storage",
		social: "communication",
		network: "networking",
		bitcoin: "finance",
		"home automation": "smarthome",
		recipe: "life",
		constructor: "other",
	}))
		expect(storeCategoryOf(raw, []), raw).toBe(expected);
	expect(storeCategoryOf("media", ["constructor"])).toBe("photos");
});

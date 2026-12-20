import {
	CATALOG_REPOSITORIES,
	type CatalogDetails,
	type CatalogSource,
	type CatalogSummary,
	compareSetups,
	STORE_CATEGORIES,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import { ago } from "@/lib/ago";

// What the App Store's pages show, as pure functions over the list the server sends.

export const appHref = (key: string) => `/store/app/${key}`;
export const installHref = (key: string) => `/store/install/${key}`;
export const categoryHref = (name: string) =>
	`/store/category/${encodeURIComponent(name)}`;
export const sourceHref = (name: string) =>
	`/store/source/${encodeURIComponent(name)}`;
/** `media` was split into Photos and video, Music and books and Downloads; its address shows the first. */
export const categoryAlias = (name: string) =>
	name === "media" ? "photos" : name;

const WORDS: Record<string, string> = {
	ai: "AI",
	iot: "IoT",
	crm: "CRM",
	cms: "CMS",
	vpn: "VPN",
	rss: "RSS",
	devtools: "Developer tools",
};

/** Every store category has an icon of its own (the icon set of the app); `package` is for a category this build does not know. */
const CATEGORY_ICONS: Record<
	(typeof STORE_CATEGORIES)[number]["id"],
	IconName
> = {
	productivity: "clipboard",
	documents: "file-text",
	ai: "cpu",
	photos: "camera",
	music: "cd",
	downloads: "download",
	desktop: "monitor",
	games: "keyboard",
	developer: "code",
	data: "database",
	websites: "globe",
	storage: "hard-drive",
	backup: "archive",
	monitoring: "activity",
	analytics: "pie-chart",
	automation: "zap",
	smarthome: "plug",
	communication: "message-square",
	security: "shield",
	networking: "network",
	finance: "tag",
	life: "sun",
	other: "package",
};

export function categoryIcon(category: string): IconName {
	return (
		(CATEGORY_ICONS as Record<string, IconName | undefined>)[category] ??
		"package"
	);
}

/** The store's name of a category ("Photos and video"); a category it does not know is written out from its id. */
export function categoryLabel(category: string): string {
	const known = STORE_CATEGORIES.find((c) => c.id === category);
	if (known) return known.label;
	const words = category
		.split(/[-_\s]+/)
		.filter(Boolean)
		.map((w) => WORDS[w.toLowerCase()] ?? w.toLowerCase())
		.join(" ");
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Other";
}

export function categoriesOf(
	apps: CatalogSummary[],
): { name: string; label: string; icon: IconName; count: number }[] {
	const counts = new Map<string, number>();
	for (const app of apps)
		counts.set(app.category, (counts.get(app.category) ?? 0) + 1);
	return [...counts]
		.map(([name, count]) => ({
			name,
			label: categoryLabel(name),
			icon: categoryIcon(name),
			count,
		}))
		.sort(
			(a, b) =>
				Number(a.name === "other") - Number(b.name === "other") ||
				b.count - a.count ||
				a.label.localeCompare(b.label),
		);
}

/** The sources that offer a tile: its own, and those of its choices. */
const offering = (app: CatalogSummary) =>
	new Set([app.source, ...(app.choices ?? []).map((c) => c.source)]);

/** The sources of the catalog with how many tiles each offers, the most first. */
export function sourcesOf(
	apps: CatalogSummary[],
): { name: CatalogSource; count: number }[] {
	const counts = new Map<CatalogSource, number>();
	for (const app of apps)
		for (const source of offering(app))
			counts.set(source, (counts.get(source) ?? 0) + 1);
	return [...counts]
		.map(([name, count]) => ({ name, count }))
		.sort(
			(a, b) =>
				b.count - a.count ||
				CATALOG_REPOSITORIES[a.name].name.localeCompare(
					CATALOG_REPOSITORIES[b.name].name,
				),
		);
}

/** Every tile the source offers, as that source has it: it opens the source's best ranked template. */
export function sourceApps(
	apps: CatalogSummary[],
	source: string,
): CatalogSummary[] {
	return apps.flatMap((app) => {
		const choice = app.choices?.find((c) => c.source === source);
		if (choice) {
			const { key, source, level, extraPermissions, unmaintained } = choice;
			return { ...app, key, source, level, extraPermissions, unmaintained };
		}
		return app.source === source ? app : [];
	});
}

/** How many sources offer the app besides the one shown. */
export const otherSources = (app: CatalogSummary) => offering(app).size - 1;

type Choice = NonNullable<CatalogDetails["choices"]>[number];

/** The setups an app can be installed with, in their order. */
export const setupOptions = (choices: Choice[]): string[] =>
	[...new Set(choices.map((c) => c.setup))].sort(compareSetups);

/** The sources that have this setup, the best ranked first. */
export const sourceOptions = (
	choices: Choice[],
	setup: string,
): CatalogSource[] => [
	...new Set(choices.filter((c) => c.setup === setup).map((c) => c.source)),
];

/** The template of this setup from this source, else the best ranked one of the setup. */
export function choiceKey(
	choices: Choice[],
	setup: string,
	source: CatalogSource,
): string {
	const having = choices.filter((c) => c.setup === setup);
	return (having.find((c) => c.source === source) ?? having[0])?.key ?? "";
}

/**
 * The address a link of a README may open: an http(s) address, absolute or made from `base` (the repository's page) for a
 * relative path. Anything else (`javascript:`, `data:`, `mailto:`, a `#` anchor, a relative path without a base) is null.
 */
export function safeHref(
	href: string | undefined,
	base: string | null,
): string | null {
	const text = (href ?? "").trim();
	if (!text || text.startsWith("#") || text.length > 2000) return null;
	try {
		const url = new URL(text, base ?? undefined);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

/** Every word of the query in the name, the summary, a tag or a setup; names that start with it first. */
export function searchApps(
	apps: CatalogSummary[],
	query: string,
): CatalogSummary[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return apps;
	const first = words[0] ?? "";
	return apps
		.filter((app) => {
			const setups = (app.choices ?? []).map((c) => c.setup);
			const hay = [app.name, app.summary, ...app.tags, ...setups]
				.join(" ")
				.toLowerCase();
			return words.every((w) => hay.includes(w));
		})
		.sort(
			(a, b) =>
				Number(b.name.toLowerCase().startsWith(first)) -
				Number(a.name.toLowerCase().startsWith(first)),
		);
}

/** The apps of a hand-picked list that the catalog holds, in the list's order. */
export function pickApps(
	apps: CatalogSummary[],
	keys: readonly string[],
): CatalogSummary[] {
	const byKey = new Map<string, CatalogSummary>(apps.map((a) => [a.key, a]));
	return keys.flatMap((key) => byKey.get(key) ?? []);
}

export const newApps = (apps: CatalogSummary[]) =>
	apps.filter((a) => a.isNew).sort((a, b) => b.firstSeen - a.firstSeen);

export type Badge = { text: string; tone: "warn" | "neutral" | "success" };

export function badgesOf(app: {
	installed: boolean;
	extraPermissions: boolean;
	level: CatalogSummary["level"];
	unmaintained: boolean;
}): Badge[] {
	return [
		...(app.installed ? [{ text: "Installed", tone: "success" as const }] : []),
		...(app.extraPermissions
			? [{ text: "Extra permissions", tone: "warn" as const }]
			: []),
		...(app.unmaintained
			? [{ text: "Not maintained", tone: "warn" as const }]
			: []),
		...(app.level === "manual"
			? [{ text: "Manual setup", tone: "neutral" as const }]
			: []),
	];
}

/** The line under the title of Discover: how old the catalog is, and why when a refresh failed. */
export function catalogAge(
	list: { updatedAt: number | null; stale: string | null },
	now: number,
): string {
	if (list.updatedAt === null) return "Not loaded yet";
	const when = ago(list.updatedAt, now);
	return list.stale === null ? `Updated ${when}` : `Last good catalog: ${when}`;
}

/** A colour of its own for a name, stable across visits. */
export function hueOf(text: string): number {
	let hash = 0;
	for (const c of text) hash = (hash * 31 + c.charCodeAt(0)) % 360;
	return hash;
}

export const UNMAINTAINED_NOTE =
	"Coolify no longer maintains this template. It may install an old version or stop working.";

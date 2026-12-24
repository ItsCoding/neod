import type { CatalogApp, StoreCategoryId } from "@neo/shared";
import { LINUXSERVER_IMAGE } from "./casaos.js";

// The one table that sorts a template into a store category. A catalog's own categories are too fine for a sidebar (Coolify's
// have about forty names, most of them with one or two apps), so each is mapped to one of `STORE_CATEGORIES` (in `@neo/shared`).
// A template without a category, or with one this table does not know, is sorted by its tags; what is left is `other`.

type Table = Record<string, Exclude<StoreCategoryId, "other">>;

/** The template's category, lower case, to the store category. */
const BY_CATEGORY: Table = {
	developer: "developer",
	utilities: "productivity",
	files: "storage",
	bitcoin: "finance",
	crypto: "finance",
	data: "data",
	social: "communication",
	network: "networking",
	gaming: "life",
	home: "life",
	photography: "photos",
	music: "music",
	books: "music",
	recipe: "life",
	"home automation": "smarthome",
	"smart home": "smarthome",
	smarthome: "smarthome",
	iot: "smarthome",
	productivity: "productivity",
	documentation: "documents",
	notes: "documents",
	documents: "documents",
	wiki: "documents",
	lms: "productivity",
	downloader: "downloads",
	downloads: "downloads",

	ai: "ai",
	mcp: "ai",

	media: "photos",
	gallery: "photos",
	video: "photos",
	// a game server is caught by the rule before the tables
	games: "life",
	rss: "productivity",

	devtools: "developer",
	development: "developer",
	"developer-tools": "developer",
	git: "developer",
	ci: "developer",
	api: "developer",

	backend: "data",
	database: "data",
	databases: "data",
	search: "data",

	cms: "websites",
	blog: "websites",

	storage: "storage",
	backup: "backup",

	monitoring: "monitoring",
	observability: "monitoring",
	analytics: "analytics",

	automation: "automation",

	messaging: "communication",
	email: "communication",
	mail: "communication",
	communication: "communication",
	helpdesk: "communication",
	chat: "communication",

	auth: "security",
	security: "security",

	proxy: "networking",
	vpn: "networking",
	dns: "networking",
	networking: "networking",

	finance: "finance",
	health: "life",
	family: "life",
};

/** A tag that says what an app is, for a template without a (known) category; the first tag of the template that is here wins. */
const BY_TAG: Table = {
	recipe: "life",
	recipes: "life",
	books: "music",
	ebooks: "music",
	music: "music",
	video: "photos",
	photos: "photos",
	gaming: "life",
	torrent: "downloads",
	downloader: "downloads",
	"home-automation": "smarthome",
	"smart-home": "smarthome",
	iot: "smarthome",
	notes: "documents",
	wiki: "documents",
	backup: "backup",
	files: "storage",
	cloud: "storage",
	database: "data",
	postgresql: "data",
	mysql: "data",
	llm: "ai",
	monitoring: "monitoring",
	analytics: "analytics",
	chat: "communication",
	email: "communication",
	vpn: "networking",
	security: "security",
	password: "security",
	automation: "automation",
	workflow: "automation",
	cms: "websites",
	blog: "websites",
	finance: "finance",
	budgeting: "finance",
	git: "developer",
	"ci-cd": "developer",
};

const to = (
	id: Exclude<StoreCategoryId, "other">,
	tags: string,
): [string, Exclude<StoreCategoryId, "other">][] =>
	tags.split(" ").map((tag) => [tag, id]);

/** A category a catalog's own names are too broad for: a tag of the template moves it to the one split off. */
const SPLITS: Partial<Record<StoreCategoryId, Table>> = {
	photos: Object.fromEntries([
		...to(
			"music",
			"music audiobooks audiobook podcasts books book ebooks ebook reading",
		),
		...to("downloads", "torrent bittorrent download downloader usenet"),
	]),
	storage: Object.fromEntries(to("backup", "backup backups")),
	monitoring: Object.fromEntries(
		to("analytics", "analytics web-analytics statistics"),
	),
	security: Object.fromEntries(
		to(
			"networking",
			"dns ddns proxy reverse-proxy vpn network networking mesh-networks zero-trust-network-access",
		),
	),
	productivity: Object.fromEntries(
		to(
			"documents",
			"notes note note-taking notebook wiki personal-wiki documents document pdf knowledge-base",
		),
	),
	life: Object.fromEntries(
		to("finance", "finance finances budgeting accounting invoicing"),
	),
};

/** What the table says of the first of these words that it has. */
function first(table: Table, words: readonly string[]) {
	for (const word of words) {
		const key = word.trim().toLowerCase();
		if (Object.hasOwn(table, key)) return table[key];
	}
	return undefined;
}

/** The store category of a template: by its category, else by its tags, else `other`. */
export function storeCategoryOf(
	category: string,
	tags: readonly string[],
): StoreCategoryId {
	// a template may list several, comma separated: the first one this table knows
	const own = first(BY_CATEGORY, category.split(","));
	if (own) return first(SPLITS[own] ?? {}, tags) ?? own;
	return first(BY_TAG, tags) ?? "other";
}

const byId = (
	id: Exclude<StoreCategoryId, "other">,
	apps: string,
): [string, Exclude<StoreCategoryId, "other">][] =>
	apps.split(" ").map((app) => [app, id]);

/**
 * Apps whose preselected template says too little to sort them ("media" or "utilities" and no tag), by appId with only
 * letters and digits. From the sanity pass over the real catalogs.
 */
const BY_APP: Table = Object.fromEntries([
	...byId(
		"downloads",
		"autobrr bitmagnet crossseed deemix deluge downtify gopeed jackett jdownloader2 justdownload lidarr " +
			"lidarrdeemix medusa metube mylar3 nzbfast nzbget nzbhydra2 pinchflat prowlarr pyload pyloadng qbittorrent " +
			"qui radarr rdtclient reaparr sabnzbd sickchill sickgear simpletorrent sonarr sportarr transmission " +
			"transmissionvpn whisparr",
	),
	...byId(
		"music",
		"airsonicadvanced audiobookshelf audiosilo beets calibre calibreweb cops kapowarr kavita koel komga " +
			"lazylibrarian lyrionmusicserver musicassistant navidrome openbooks opodsync peartune podfetch roonserver " +
			"swingmusic ubooquity",
	),
	...byId("documents", "codexdocs dokuwiki hedgedoc wikijs"),
	...byId("communication", "stalwartmail"),
]);

/** The tables, for the test that checks them against `STORE_CATEGORIES`. */
export const CATEGORY_TABLES = { BY_CATEGORY, BY_TAG, BY_APP, ...SPLITS };

/**
 * Web apps that look like a desktop, by appId: a LinuxServer image on 3000 or 3001, or a desktop mark that the converter
 * sets as a precaution (an image it cannot read). Their template's category decides.
 */
export const DESKTOP_EXCEPTIONS: readonly string[] = [
	"wikijs",
	"pairdrop",
	"codimd",
	"hedgedoc",
	"mstream",
	"netbootxyz",
	"openvscodeserver",
	"raneto",
	"emulatorjs",
	"invidious",
	"openvpnas",
];

/** A word (or two) of an app's id or name that says it is, or runs, a game server. */
export const GAME_SERVER_NAMES: readonly string[] = [
	"minecraft",
	"valheim",
	"palworld",
	"factorio",
	"terraria",
	"satisfactory",
	"ark",
	"counter strike",
	"pterodactyl",
	"pelican",
	"crafty",
];

const GAME_SERVER_KINDS = new Set([
	"game server",
	"game servers",
	"gameserver",
]);

type CategoryInput = Pick<
	CatalogApp,
	"appId" | "name" | "category" | "tags" | "services" | "web" | "desktop"
>;

/** The appId as the lists by app write it. */
const idOf = (app: CategoryInput) =>
	app.appId.toLowerCase().replace(/[^a-z0-9]/g, "");

function isDesktop(app: CategoryInput): boolean {
	if (DESKTOP_EXCEPTIONS.includes(idOf(app))) return false;
	const images = app.services.map((s) => s.image?.toLowerCase() ?? "");
	const web = app.services.find((s) => s.name === app.web?.service)?.image;
	return (
		app.desktop === true ||
		images.some((i) => i.replace(/^docker\.io\//, "").startsWith("kasmweb/")) ||
		[app.appId.toLowerCase(), app.name.toLowerCase(), ...images].some((text) =>
			text.includes("webtop"),
		) ||
		((app.web?.port === 3000 || app.web?.port === 3001) &&
			LINUXSERVER_IMAGE.test(web ?? ""))
	);
}

function isGameServer(app: CategoryInput): boolean {
	const kind = (text: string) =>
		GAME_SERVER_KINDS.has(text.toLowerCase().replace(/[-_]/g, " ").trim());
	if ([...app.category.split(","), ...app.tags].some(kind)) return true;
	return [app.appId, app.name].some((text) => {
		const words = ` ${text
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.join(" ")} `;
		return GAME_SERVER_NAMES.some((name) => words.includes(` ${name} `));
	});
}

/**
 * The store category of an app: a desktop app, a game server, else the one the sanity pass gave it, else what its
 * template's category and tags say.
 */
export function appCategoryOf(app: CategoryInput): StoreCategoryId {
	if (isDesktop(app)) return "desktop";
	if (isGameServer(app)) return "games";
	return first(BY_APP, [idOf(app)]) ?? storeCategoryOf(app.category, app.tags);
}

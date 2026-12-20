import type {
	CatalogApp,
	CatalogDetails,
	CatalogReadme,
	CatalogSummary,
} from "@neo/shared";

// Fixtures of the App Store's tests.

export const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const DAY = 24 * 3600_000;

export function summary(
	id: string,
	over: Partial<CatalogSummary> = {},
): CatalogSummary {
	return {
		key: `coolify.${id}`,
		source: "coolify",
		name: id.charAt(0).toUpperCase() + id.slice(1),
		summary: `What ${id} is for`,
		category: "photos",
		tags: [],
		icon: null,
		level: "basic",
		extraPermissions: false,
		unmaintained: false,
		firstSeen: 0,
		isNew: false,
		installed: false,
		...over,
	};
}

const choice = (key: string, setup: string) => ({
	key,
	source: key.split(".")[0] as CatalogSummary["source"],
	level: "basic" as CatalogSummary["level"],
	extraPermissions: false,
	unmaintained: false,
	setup,
});

/** Gitea from three sources, two setups of them from Coolify. */
export const giteaChoices = [
	choice("runtipi.gitea", "Standard"),
	choice("casaos.gitea", "Standard"),
	choice("coolify.gitea-with-postgresql", "PostgreSQL"),
	choice("coolify.gitea-with-mysql", "MySQL"),
];

/** Tiles with choices: several sources (Gitea), several setups of one (WordPress), none (Notes). */
export const sourceTiles = () => [
	summary("gitea", {
		key: "runtipi.gitea",
		source: "runtipi",
		choices: giteaChoices,
	}),
	summary("wordpress", {
		key: "coolify.wordpress-with-mariadb",
		choices: [
			choice("coolify.wordpress-with-mariadb", "MariaDB"),
			choice("coolify.wordpress-with-mysql", "MySQL"),
			choice("coolify.wordpress-without-database", "Without database"),
		],
	}),
	summary("notes"),
];

export function catalogList(apps: CatalogSummary[], over = {}) {
	return {
		apps,
		updatedAt: NOW - 3 * DAY,
		stale: null as string | null,
		featured: ["coolify.gallery", "coolify.missing", "coolify.panel"],
		starters: ["coolify.notes"],
		failed: [],
		refreshing: false,
		...over,
	};
}

export function app(over: Partial<CatalogApp> = {}): CatalogApp {
	return {
		key: "coolify.gallery",
		source: "coolify",
		appId: "gallery",
		sourceHash: "abc",
		converterVersion: 1,
		name: "Gallery",
		summary: "A photo gallery for your own pictures.",
		category: "photos",
		tags: ["photo"],
		icon: null,
		documentation: null,
		templateFile: null,
		repoHints: [],
		compose: "services:\n  gallery:\n    image: nginx\n",
		services: [
			{ name: "gallery", image: "nginx:1.27-alpine", ports: [3000] },
			{ name: "db", image: "postgres:16-alpine", ports: [5432] },
		],
		web: { service: "gallery", port: 3000 },
		fields: [
			{
				key: "ADMIN_EMAIL",
				label: "Admin email",
				type: "text",
				required: true,
				default: null,
				generator: null,
			},
			{
				key: "TITLE",
				label: "Title",
				type: "text",
				required: false,
				default: "My gallery",
				generator: null,
			},
			{
				key: "SERVICE_PASSWORD_POSTGRES",
				label: "Postgres password",
				type: "generated",
				required: false,
				default: null,
				generator: "password",
			},
		],
		folders: [
			{
				id: "gallery:/usr/src/photos",
				label: "Photos",
				service: "gallery",
				target: "/usr/src/photos",
				volume: "gallery-photos",
				kind: "user",
			},
			{
				id: "db:/var/lib/postgresql/data",
				label: "Db",
				service: "db",
				target: "/var/lib/postgresql/data",
				volume: "gallery-db",
				kind: "app",
			},
		],
		level: "basic",
		manualReason: null,
		extraPermissions: false,
		unmaintained: false,
		...over,
	};
}

/** What the details page gets: the manifest and where the project and the template can be read about. */
export function details(over: Partial<CatalogDetails> = {}): CatalogDetails {
	return {
		...app(),
		installed: false,
		links: {
			repo: "https://github.com/example/gallery",
			documentation: "https://example.org/gallery/docs",
			template:
				"https://github.com/coollabsio/coolify/blob/main/templates/compose/gallery.yaml",
		},
		...over,
	};
}

/** The README of the project as the server hands it over. */
export function readme(over: Partial<CatalogReadme> = {}): CatalogReadme {
	return {
		state: "ok",
		markdown: "# Gallery\n\nKeep your pictures.\n\n- Fast\n- Small",
		images: [
			{
				id: "0123456789abcdef",
				alt: "The overview",
				src: "/api/catalog/readme-image/coolify.gallery/0123456789abcdef",
			},
			{
				id: "fedcba9876543210",
				alt: "The library",
				src: "/api/catalog/readme-image/coolify.gallery/fedcba9876543210",
			},
		],
		base: "https://github.com/example/gallery/blob/HEAD/",
		fetchedAt: NOW - 3600_000,
		stale: false,
		truncated: false,
		...over,
	};
}

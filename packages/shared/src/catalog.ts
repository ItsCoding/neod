// The App Store: what the server and the web app say to each other (docs/app-store.md). The manifest is what neo made of a
// catalog's template; the client sends ids and values only, and the server renders from its own stored manifest.

import { z } from "zod";
import { InternalLabel, Port, SetDirectInput } from "./publishing.js";
import { StackDataPlace } from "./stack-data.js";
import { EnvKey, EnvValue } from "./stack-env.js";
import { NewStackName, ServiceName } from "./stack-names.js";
import { ComposeCheck, RiskCode } from "./stacks.js";
import { NormalisedAbsolutePath } from "./terminal.js";

export const CatalogFormat = z.enum([
	"coolify",
	"runtipi",
	"casaos",
	"umbrel",
	"dokploy",
	"caprover",
	"compose",
]);
export type CatalogFormat = z.infer<typeof CatalogFormat>;

/**
 * A repository is the durable identity in manifest keys and install provenance. `format` only chooses the adapter, so
 * two repositories using the same catalog schema cannot overwrite one another.
 */
export const CATALOG_REPOSITORIES = {
	coolify: {
		name: "Coolify",
		format: "coolify",
		url: "https://github.com/coollabsio/coolify",
		branch: "main",
		catalogPath: "templates/compose",
		kind: "official",
		priority: 1,
	},
	runtipi: {
		name: "Runtipi",
		format: "runtipi",
		url: "https://github.com/runtipi/runtipi-appstore",
		branch: "master",
		catalogPath: "apps",
		kind: "official",
		priority: 0,
	},
	casaos: {
		name: "CasaOS",
		format: "casaos",
		url: "https://github.com/IceWhaleTech/CasaOS-AppStore",
		branch: "main",
		catalogPath: "Apps",
		kind: "official",
		priority: 2,
	},
	umbrel: {
		name: "Umbrel",
		format: "umbrel",
		url: "https://github.com/getumbrel/umbrel-apps",
		branch: "master",
		catalogPath: ".",
		kind: "official",
		priority: 8,
	},
	linuxserver: {
		name: "LinuxServer",
		format: "casaos",
		url: "https://github.com/WisdomSky/LinuxServer-AppStore",
		branch: "main",
		catalogPath: "Apps",
		kind: "community",
		priority: 3,
	},
	geiserx: {
		name: "GeiserX",
		format: "runtipi",
		url: "https://github.com/GeiserX/runtipi-appstore",
		branch: "main",
		catalogPath: "apps",
		kind: "community",
		priority: 4,
	},
	dokploy: {
		name: "Dokploy",
		format: "dokploy",
		url: "https://github.com/Dokploy/templates",
		branch: "main",
		catalogPath: "blueprints",
		kind: "official",
		priority: 5,
	},
	caprover: {
		name: "CapRover",
		format: "caprover",
		url: "https://github.com/caprover/one-click-apps",
		branch: "master",
		catalogPath: "public/v5/apps",
		kind: "official",
		priority: 6,
	},
	haxxnet: {
		name: "Haxxnet Compose Examples",
		format: "compose",
		url: "https://github.com/Haxxnet/Compose-Examples",
		branch: "main",
		catalogPath: "examples",
		kind: "community",
		priority: 7,
	},
} as const satisfies Record<
	string,
	{
		name: string;
		format: CatalogFormat;
		url: string;
		branch: string;
		catalogPath: string;
		kind: "official" | "community";
		priority: number;
	}
>;

export const CatalogSource = z.enum([
	"coolify",
	"runtipi",
	"casaos",
	"umbrel",
	"linuxserver",
	"geiserx",
	"dokploy",
	"caprover",
	"haxxnet",
]);
export type CatalogSource = z.infer<typeof CatalogSource>;

export const catalogRepository = (source: CatalogSource) =>
	CATALOG_REPOSITORIES[source];

/** The setup of a template that is no `-with-` or `-without-database` variant of an app. */
export const STANDARD_SETUP = "Standard";
const SETUP_ORDER = [STANDARD_SETUP, "PostgreSQL", "MariaDB", "MySQL"];

/** The order of an app's setups: Standard, PostgreSQL, MariaDB, MySQL, then the others by name. */
export function compareSetups(a: string, b: string): number {
	const rank = (s: string) => {
		const at = SETUP_ORDER.indexOf(s);
		return at < 0 ? SETUP_ORDER.length : at;
	};
	return rank(a) - rank(b) || a.localeCompare(b);
}

/** `<source>.<appId>`. The app id is the template's file name without extension. */
export const CatalogKey = z
	.string()
	.regex(/^[a-z]+\.[a-z0-9][a-z0-9_-]{0,80}$/);
export type CatalogKey = z.infer<typeof CatalogKey>;

/** `guided` arrives with version 2. `manual`: the wizard is not offered, the compose file opens in the stack editor. */
export const CatalogLevel = z.enum(["guided", "basic", "manual"]);
export type CatalogLevel = z.infer<typeof CatalogLevel>;

/**
 * The categories the store shows. A template's own category (Coolify has about forty, most with one or two apps) is mapped to one
 * of these by `appCategoryOf` in `@neo/catalog`; `other` collects what fits none. The summaries carry the id.
 */
export const STORE_CATEGORIES = [
	{ id: "productivity", label: "Productivity" },
	{ id: "documents", label: "Documents and notes" },
	{ id: "ai", label: "AI" },
	{ id: "photos", label: "Photos and video" },
	{ id: "music", label: "Music and books" },
	{ id: "downloads", label: "Downloads" },
	{ id: "desktop", label: "Desktop apps" },
	{ id: "games", label: "Game servers" },
	{ id: "developer", label: "Developer tools" },
	{ id: "data", label: "Databases" },
	{ id: "websites", label: "Websites and content" },
	{ id: "storage", label: "Files and storage" },
	{ id: "backup", label: "Backup" },
	{ id: "monitoring", label: "Monitoring" },
	{ id: "analytics", label: "Analytics" },
	{ id: "automation", label: "Automation" },
	{ id: "smarthome", label: "Smart home" },
	{ id: "communication", label: "Communication" },
	{ id: "security", label: "Security" },
	{ id: "networking", label: "Networking" },
	{ id: "finance", label: "Finance" },
	{ id: "life", label: "Home and life" },
	{ id: "other", label: "Other" },
] as const;
export type StoreCategoryId = (typeof STORE_CATEGORIES)[number]["id"];

export const CatalogField = z.object({
	key: z.string(),
	label: z.string(),
	type: z.enum(["text", "secret", "generated"]),
	required: z.boolean(),
	default: z.string().nullable(),
	generator: z.string().nullable(),
	length: z.number().int().optional(),
	min: z.number().optional(),
	max: z.number().optional(),
	options: z
		.array(z.object({ value: z.string(), label: z.string() }))
		.optional(),
	format: z.enum(["boolean", "number", "email"]).optional(),
	/**
	 * The template's own default is the empty text. The owner fills it in or says on purpose that it stays empty
	 * (`confirmedEmpty`). Optional so that manifests stored before this still parse.
	 */
	emptyNeedsConfirm: z.boolean().optional(),
});
export type CatalogField = z.infer<typeof CatalogField>;
/**
 * The wizard and the server apply the same constraints to owner-entered values. `confirmedEmpty`: the keys of the
 * fields the owner chose to leave empty; a key that is no field of the app is of no interest here.
 */
export function catalogFieldError(
	field: CatalogField,
	value: string,
	confirmedEmpty: readonly string[] = [],
): string | null {
	if (value === "") {
		if (field.required) return `${field.label} is needed`;
		if (field.emptyNeedsConfirm && !confirmedEmpty.includes(field.key))
			return `${field.label} is empty: give it a value or leave it empty on purpose`;
		return null;
	}
	if (
		field.format === "number" &&
		(!value.trim() || !Number.isFinite(Number(value)))
	)
		return "Expected a number";
	if (
		(field.min !== undefined && Number(value) < field.min) ||
		(field.max !== undefined && Number(value) > field.max)
	)
		return field.label + " is outside the allowed range";
	if (field.options && !field.options.some((o) => o.value === value))
		return "Choose a listed value for " + field.label;
	if (field.format === "boolean" && value !== "true" && value !== "false")
		return "Expected true or false";
	if (field.format === "email" && !/^[^@\s]+@[^@\s]+$/.test(value))
		return "Expected an email address";
	return null;
}

/** One persistent mount of a service. Two folders with the same `volume` share one choice. */
export const CatalogFolder = z.object({
	id: z.string(),
	label: z.string(),
	service: z.string(),
	target: z.string(),
	volume: z.string(),
	kind: z.enum(["user", "app"]),
});
export type CatalogFolder = z.infer<typeof CatalogFolder>;

export const CatalogService = z.object({
	name: z.string(),
	image: z.string().nullable(),
	/** The container ports the template names. */
	ports: z.array(z.number().int()),
});
export type CatalogService = z.infer<typeof CatalogService>;

export const CatalogApp = z.object({
	key: CatalogKey,
	upstreamVersion: z.string().optional(),
	notes: z.array(z.string()).optional(),
	source: CatalogSource,
	appId: z.string(),
	extraFiles: z
		.array(z.object({ path: z.string(), base64: z.string() }))
		.optional(),
	requiresProjectBackup: z.boolean().optional(),
	sourceHash: z.string(),
	converterVersion: z.number().int(),
	name: z.string(),
	summary: z.string(),
	category: z.string(),
	tags: z.array(z.string()),
	/** A path inside the source's icon folder; never a URL. */
	icon: z.string().nullable(),
	/** The project's documentation address as the template names it (http or https). Apps stored before it was read have none. */
	documentation: z.string().nullable().default(null),
	/** GitHub repositories the template points to (image labels, comments), best first. Not checked for being the project's own. */
	repoHints: z.array(z.string()).max(3).default([]),
	/** The template's file in the source (`grist.yaml`), for the link to its origin. */
	templateFile: z.string().nullable().default(null),
	compose: z.string(),
	services: z.array(CatalogService),
	web: z.object({ service: z.string(), port: z.number().int() }).nullable(),
	fields: z.array(CatalogField),
	folders: z.array(CatalogFolder),
	level: CatalogLevel,
	manualReason: z.string().nullable(),
	extraPermissions: z.boolean(),
	/** The source says it no longer maintains the template (`ignore: true`). */
	unmaintained: z.boolean(),
	/** A remote desktop with no login of its own (a LinuxServer KasmVNC or Selkies container): an address that lets anyone in needs the owner's word. */
	desktop: z.literal(true).optional(),
});
export type CatalogApp = z.infer<typeof CatalogApp>;

/** Where the project and the template can be read about: web addresses neo made or the template named, to open in a new tab. */
export const CatalogLinks = z.object({
	/** The project's repository on GitHub, when its documentation address or its image names it. */
	repo: z.string().nullable(),
	/** The documentation address the template names. */
	documentation: z.string().nullable(),
	/** The template in the Coolify repository: where the app came from. */
	template: z.string().nullable(),
});
export type CatalogLinks = z.infer<typeof CatalogLinks>;

/** What the details page gets: the manifest and its links. */
const choices = z
	.array(
		CatalogApp.pick({
			key: true,
			source: true,
			level: true,
			extraPermissions: true,
			unmaintained: true,
			upstreamVersion: true,
		}).extend({ setup: z.string() }),
	)
	.optional();
export const CatalogDetails = CatalogApp.extend({
	links: CatalogLinks,
	choices,
	/** Whether this template is installed; the list says it for the whole tile. */
	installed: z.boolean(),
	/** The files neo writes into the project at install (their paths and sizes; their content stays on the server). */
	files: z
		.array(z.object({ path: z.string(), bytes: z.number().int().min(0) }))
		.optional(),
});
export type CatalogDetails = z.infer<typeof CatalogDetails>;

/**
 * The README of the project, fetched and cleaned by the server. `ok`: there is a README (`stale` when it could not be renewed);
 * `none`: the repository has none; `offline`: it could not be asked and nothing is kept; `no-source`: no repository is known.
 */
export const CatalogReadme = z.object({
	state: z.enum(["ok", "none", "offline", "no-source"]),
	/** Markdown without images and without HTML. */
	markdown: z.string(),
	/** The images of the README that the server fetched, in order: `src` is a path under this server, never a third party's. */
	images: z.array(
		z.object({
			id: z.string().regex(/^[0-9a-f]{16}$/),
			alt: z.string(),
			src: z.string(),
		}),
	),
	/** Where the README's relative links lead (the repository's page); null without one. */
	base: z.string().nullable(),
	fetchedAt: z.number().nullable(),
	stale: z.boolean(),
	/** The README was longer than the limit and is cut. */
	truncated: z.boolean(),
});
export type CatalogReadme = z.infer<typeof CatalogReadme>;

export type CatalogSummary = Pick<
	CatalogApp,
	| "key"
	| "source"
	| "name"
	| "summary"
	| "category"
	| "icon"
	| "level"
	| "extraPermissions"
	| "unmaintained"
> & {
	choices?: CatalogDetails["choices"];
	/** The template's tags: the search matches them. */
	tags: string[];
	firstSeen: number;
	isNew: boolean;
	installed: boolean;
};

// ---- inputs ----

export const AddressReach = z.enum(["lan", "tailnet", "both"]);
export type AddressReach = z.infer<typeof AddressReach>;

export const AddressInput = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("home"),
		label: InternalLabel,
		service: ServiceName,
		port: Port,
		reach: AddressReach,
		signIn: z.boolean(),
	}),
	z.object({
		type: z.literal("public"),
		/** The full name; the server splits it into one label and a zone of the Cloudflare account. */
		domain: z
			.string()
			.min(3)
			.max(253)
			.regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/),
		service: ServiceName,
		port: Port,
		access: z.enum(["email", "anyone"]),
		emails: z.array(z.email()).max(50),
	}),
	z.object({
		type: z.literal("direct"),
		hostPort: SetDirectInput.shape.hostPort,
		service: ServiceName,
		port: Port,
	}),
]);
export type AddressInput = z.infer<typeof AddressInput>;

/**
 * Whether an address of the list lets anyone who can open it into a desktop that has no login of its own: a home address
 * without neo's sign-in, a direct port, a public address for anyone.
 */
export function exposesDesktop(addresses: readonly AddressInput[]): boolean {
	return addresses.some(
		(a) =>
			a.type === "direct" ||
			(a.type === "home" && !a.signIn) ||
			(a.type === "public" && a.access === "anyone"),
	);
}

/** `path: null` keeps the docker volume. */
export const FolderChoice = z.object({
	id: z.string().min(1).max(300),
	path: NormalisedAbsolutePath.nullable(),
});
export type FolderChoice = z.infer<typeof FolderChoice>;

/** The variables the owner filled in, by name. */
export const CatalogValues = z.record(EnvKey, EnvValue);
/** The fields the owner chose to leave empty, by name (see `emptyNeedsConfirm`). */
export const ConfirmedEmpty = z.array(EnvKey).max(1000).optional();

const Folders = z.array(FolderChoice).max(100);

export const InstallInput = z
	.object({
		opId: z.uuid(),
		key: CatalogKey,
		name: NewStackName,
		values: CatalogValues,
		confirmedEmpty: ConfirmedEmpty,
		folders: Folders,
		/** Where the app's own data goes: the system disk (absent) or a data disk. */
		dataPlace: StackDataPlace.optional(),
		addresses: z.array(AddressInput).max(20),
		/** Which address is the app's own URL. */
		primary: z.number().int().nonnegative().nullable(),
		acknowledge: z.array(RiskCode).max(20),
		backup: z.boolean(),
		/**
		 * The `version` of the preview the owner looked at: the ticks are for what that one asks. Without it, whatever the
		 * app asks for waits for the owner on the stack's page.
		 */
		version: z.string().max(300).optional(),
		/** The owner confirmed that a desktop app (`CatalogApp.desktop`) with no login of its own may be opened to anyone who reaches the address. */
		desktopAcknowledged: z.boolean().optional(),
	})
	.superRefine((input, ctx) => {
		const issue = (message: string, path: (string | number)[]) =>
			ctx.addIssue({ code: "custom", message, path });
		let directs = 0;
		for (const [i, address] of input.addresses.entries()) {
			if (address.type === "direct" && ++directs > 1)
				issue("An app has at most one direct port", ["addresses", i]);
			if (
				address.type === "public" &&
				address.access === "email" &&
				address.emails.length === 0
			)
				issue("Email login needs at least one email address", [
					"addresses",
					i,
					"emails",
				]);
		}
		if (input.primary !== null && input.primary >= input.addresses.length)
			issue("The app's own address is not in the list", ["primary"]);
	});
export type InstallInput = z.infer<typeof InstallInput>;

export const InstallResult = z.object({
	name: z.string(),
	jobId: z.string(),
	/** What did not work and the owner has to know, in plain sentences. */
	warnings: z.array(z.string()),
});
export type InstallResult = z.infer<typeof InstallResult>;

export const CatalogGetInput = z.object({ key: CatalogKey });

export const CatalogPreviewInput = z.object({
	key: CatalogKey,
	name: NewStackName,
	values: CatalogValues,
	confirmedEmpty: ConfirmedEmpty,
	folders: Folders,
});
export type CatalogPreviewInput = z.infer<typeof CatalogPreviewInput>;

/** What tells two conversions of one app apart: what one asks for need not be what the other does. */
export const catalogVersion = (app: {
	sourceHash: string;
	converterVersion: number;
}): string => `${app.sourceHash}:${app.converterVersion}`;

/** The check of the stack editor, with the compose file that was checked (variables stay variables). */
export const CatalogPreview = ComposeCheck.extend({
	compose: z.string(),
	/** Which conversion of the app this is (`InstallInput.version`). */
	version: z.string().optional(),
});
export type CatalogPreview = z.infer<typeof CatalogPreview>;

/** A folder to make below one of the listed locations; `rel` is checked part by part on the server. */
export const CatalogMakeFolderInput = z.object({
	location: z.string().min(1).max(200),
	rel: z.string().min(1).max(1000),
});
export type CatalogMakeFolderInput = z.infer<typeof CatalogMakeFolderInput>;

/** The label of a service that runs once and ends (the owner of app data): exit 0 is its healthy state. */
export const ONESHOT_LABEL = "neo.oneshot";

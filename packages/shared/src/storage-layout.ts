import { z } from "zod";
import { MountName } from "./storage.js";

// The storage rule (docs/storage-order.md): every stored thing is one of three kinds and lives where its kind says.
//
//   yours  the home folder and the Home share; the owner is the login user
//   apps   /srv/stacks/<stack>, Docker volumes, <neo share>/<box>/docker/<stack>; the owner is the app or neo
//   neod   /var/lib/neo, /var/lib/libvirt, /opt/neo, /etc/neo, <neo share>/<box>/{backups,machines,images}; neo or root
//
// This file is the one description of that rule that the server and the web share: the setting `storage.layout` (which share
// is "neod's share", which is the "Home share", the display names, the folder of each box below the neo share), the path
// builders, and the shape of the "where things are" registry (`UsedFolder`). Nothing here touches a disk.

export const StorageKind = z.enum(["yours", "apps", "neod"]);
export type StorageKind = z.infer<typeof StorageKind>;

/** The folder of one box below the neo share: lower case letters, digits and `-`, 1 to 31 characters, starting with a letter or digit. */
export const BoxFolder = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/);
export type BoxFolder = z.infer<typeof BoxFolder>;

/** A box as the layout names it: `local` (this host) or `box-` and 8 hex digits (another box). */
export const LayoutBox = z.string().regex(/^(local|box-[0-9a-f]{8})$/);
export type LayoutBox = z.infer<typeof LayoutBox>;

/** A display name of a share: 1 to 40 characters once trimmed, no control characters. */
export const ShareLabel = z
	.string()
	.trim()
	.min(1)
	.max(40)
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
	.refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
		message: "must not contain control characters",
	});

export const StorageLayout = z
	.strictObject({
		v: z.literal(1),
		/** "neod's share": the share below which each box has its folder `<box>/{docker,backups,machines,images}`. */
		neoShare: MountName.nullable(),
		/** The "Home share": common to all boxes; the login user's files on the NAS. */
		homeShare: MountName.nullable(),
		/** Display names by mount name. The mount name itself never changes. */
		labels: z.record(MountName, ShareLabel),
		/** The folder of each box below the neo share, by box id. */
		boxFolders: z.record(LayoutBox, BoxFolder),
	})
	.refine((l) => l.neoShare === null || l.neoShare !== l.homeShare, {
		message: "A share is either neod's share or the Home share, not both",
		path: ["homeShare"],
	})
	.refine(
		(l) => {
			const folders = Object.values(l.boxFolders);
			return new Set(folders).size === folders.length;
		},
		{ message: "Two boxes cannot share a folder", path: ["boxFolders"] },
	);
export type StorageLayout = z.infer<typeof StorageLayout>;

/** No roles, no names, no box folders: what a host without a configured layout has. */
export const EMPTY_STORAGE_LAYOUT: StorageLayout = {
	v: 1,
	neoShare: null,
	homeShare: null,
	labels: {},
	boxFolders: {},
};

/** The kinds of folder neod keeps for a box below the neo share (`memory`: the conversations of Memory). */
export type NeoPart = "docker" | "backups" | "machines" | "images" | "memory";

/** A plain folder name: not empty, no `/` or `\`, no control character. */
const isSegment = (segment: string): boolean =>
	segment !== "" &&
	!segment.includes("/") &&
	!segment.includes("\\") &&
	![...segment].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20);

/**
 * A folder below the neo share: `<box folder>/<part>/<rest...>` and the share it is on. Null when no neo share is set or the box has
 * no folder (nothing is guessed). A `rest` segment that is empty, `.`, `..` or holds a `/` is refused with an error.
 */
export function neoFolder(
	layout: StorageLayout,
	box: string,
	part: NeoPart,
	...rest: string[]
): { share: MountName; folder: string } | null {
	const share = layout.neoShare;
	// an own key only: `constructor` or `__proto__` of a box id from elsewhere is no folder
	const boxFolder = Object.hasOwn(layout.boxFolders, box)
		? layout.boxFolders[box]
		: undefined;
	if (share === null || boxFolder === undefined) return null;
	for (const segment of rest)
		if (!isSegment(segment) || segment === "." || segment === "..")
			throw new RangeError(`Not a plain folder name: ${segment}`);
	return { share, folder: [boxFolder, part, ...rest].join("/") };
}

/**
 * The folder name a host name makes: lower case, every run of other characters one `-`, none at the ends, at most 31 characters.
 * `Neo-Host.local` is `neo-host-local`; a name with nothing usable in it is `box`.
 */
export function boxFolderFromHostname(hostname: string): string {
	const slug = hostname
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 31)
		.replace(/-+$/, "");
	return slug === "" ? "box" : slug;
}

/** What the owner calls a share: the display name, or the mount name while there is none. */
export function shareLabel(layout: StorageLayout, name: MountName): string {
	return layout.labels[name] ?? name;
}

// ---- the home folder and neod's own folders in it ----

/** The folders neod makes in the home folder, only when they are missing. Nothing else is created, renamed, moved or deleted there. */
export const HOME_FOLDERS = ["Documents", "Downloads", "Pictures"] as const;
/** neod's own folder in the home folder, and what is in it. */
export const NEO_HOME_DIR = ".neo";
export const NEO_HOME_PARTS = ["deploy", "logs", "uploads"] as const;

/** The prefix of a folder the one-time move keeps instead of deleting. */
export const OLD_PREFIX = "_old-";
export const KEEP_OLD_DAYS = 14;
/** Releases kept in `~/.neo/deploy`. */
export const KEEP_DEPLOYS = 3;
/** Logs in `~/.neo/logs` older than this are removed. */
export const KEEP_LOG_DAYS = 30;

// ---- the registry: who uses which folder and where a path is written ----

/** One place a path is written: a setting, a table column, a compose file, an env file, a stack mount, a machine disk. */
export const PathRef = z.strictObject({
	where: z.enum([
		"setting",
		"table",
		"compose",
		"env",
		"stack_mount",
		"libvirt",
	]),
	/** The setting key, `<table>:<row id>`, the stack name, or the machine name. */
	key: z.string().max(300),
	/** The field inside it (a dotted path in a setting or row, the file name for a compose or env file). */
	field: z.string().max(200),
	/** The path as neod sees it (a share path is `<mount root>/<share>/<folder>`). Empty when `unreadable`. */
	value: z.string().max(1000),
	/** The place could not be read or understood: it is reported, never skipped. */
	unreadable: z.boolean().optional(),
});
export type PathRef = z.infer<typeof PathRef>;

export const FolderUserType = z.enum([
	"stack",
	"machine",
	"backup",
	"icloud",
	"takeout",
	"notes",
	"iso",
	"apps",
	"drop",
	"neod",
	"container",
]);
export type FolderUserType = z.infer<typeof FolderUserType>;

export const FolderUser = z.strictObject({
	type: FolderUserType,
	name: z.string().max(200),
	refs: z.array(PathRef),
});
export type FolderUser = z.infer<typeof FolderUser>;

export const BackedUp = z.enum(["yes", "no", "partly", "unknown"]);
export type BackedUp = z.infer<typeof BackedUp>;

export const UsedFolder = z.strictObject({
	path: z.string().max(1000),
	kind: StorageKind,
	/** What the folder is for, in a sentence. */
	purpose: z.string().max(300),
	users: z.array(FolderUser),
	backedUp: BackedUp,
	/** From the last space scan; null when the folder was not in one. */
	sizeBytes: z.number().int().nonnegative().nullable(),
	/** When that scan finished (epoch ms); null with `sizeBytes`. */
	sizeAt: z.number().int().nonnegative().nullable(),
	/** The installer, the helper or the self-update expect the folder at this path: it is not moved. */
	fixed: z.boolean(),
});
export type UsedFolder = z.infer<typeof UsedFolder>;

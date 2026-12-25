import { join } from "node:path";
import { type NEO_SELF_CONTENTS, NEO_SELF_STAGING_NAME } from "@neo/shared";
import { z } from "zod";
import { memoryDirs } from "../../memory/location.js";

// Where neo's own data lives on this host, and what a backup of neo mounts (milestone B2). One place for the env defaults of
// `main.ts`, so that the backup in the server, the swap in the root unit and the command line of a fresh install agree.

/** The places a backup of neo reads and a restore of neo replaces. Defaults are those of `main.ts`. */
export interface NeoSelfPaths {
	db: string;
	secretKey: string;
	/** `NEO_STAGING_DIR`: a run's staged copies and restored snapshots live in `<stagingRoot>/neo-self/<id>`. */
	stagingRoot: string;
	/** `NEO_RESTORED_DIR`: restored copies and what a restore in place replaced. */
	restoredRoot: string;
	stacksRoot: string;
	stacksState: string;
	wallpaperDir: string;
	iconsDir: string;
	notesDir: string;
	/**
	 * Where a restore leaves the backup's copy of Memory's conversations (`<NEO_MEMORY_DIR>-restored`). They are read from
	 * where Memory has them (the disk or the NAS), and put back from here: never over what is there.
	 */
	memoryRestoredDir: string;
	/** neo's configuration file (root's, group neo may read it). */
	envFile: string;
}

export const DEFAULT_STAGING_ROOT = "/var/lib/neo/staging";
export const DEFAULT_RESTORED_ROOT = "/var/lib/neo/restored";
export const NEO_ENV_FILE = "/etc/neo/neo.env";

export function neoSelfPathsFromEnv(
	env: Record<string, string | undefined> = process.env,
): NeoSelfPaths {
	return {
		db: env.NEO_DB ?? "/var/lib/neo/neo.db",
		secretKey: env.NEO_SECRET_KEY ?? "/var/lib/neo/secret.key",
		stagingRoot: env.NEO_STAGING_DIR ?? DEFAULT_STAGING_ROOT,
		restoredRoot: env.NEO_RESTORED_DIR ?? DEFAULT_RESTORED_ROOT,
		stacksRoot: env.NEO_STACKS_ROOT ?? "/srv/stacks",
		stacksState: env.NEO_STACKS_STATE ?? "/var/lib/neo/stacks",
		wallpaperDir: env.NEO_WALLPAPER_DIR ?? "/var/lib/neo/desktop/wallpaper",
		iconsDir: env.NEO_ICONS_DIR ?? "/var/lib/neo/desktop/icons",
		notesDir: env.NEO_NOTES_DIR ?? "/var/lib/neo/notes",
		memoryRestoredDir: memoryDirs(env.NEO_MEMORY_DIR ?? "/var/lib/neo/memory")
			.restored,
		envFile: NEO_ENV_FILE,
	};
}

/** The folder of the staged copies and restored snapshots: `<stagingRoot>/neo-self`. */
export const stagingBaseOf = (stagingRoot: string): string =>
	join(stagingRoot, NEO_SELF_STAGING_NAME);

/** The mount of Memory's stored conversations. */
export const MEMORY_MOUNT = "memory";

/** Where Memory has its conversations now; `mark`: a file that must be there for the folder to be them (on a NAS). */
export interface Conversations {
	dir: string;
	mark: string | null;
	/** Some of them are elsewhere just now (a move or a restore was cut off): what is here is backed up, and said so. */
	partial?: true;
}

/** Inside the restic container and inside every snapshot: the one tree a backup of neo writes. */
export const SELF_TREE = "/neo-self";

type ContentId = (typeof NEO_SELF_CONTENTS.included)[number]["id"];

/**
 * The mounts of a backup of neo, one row per folder or file the restic container reads (always read-only). `content` is the
 * entry of `NEO_SELF_CONTENTS` it belongs to: a test fails when this list and that one drift apart. `staged` mounts are made fresh
 * for each run in the run's staging folder (the online copy of the database, the key, the configuration); the others are neo's
 * own folders. `swap` names where a restore puts the folder back (null: restored for the owner to look at, never put in place).
 */
export interface SelfMount {
	/** The id of the mount, also its folder name below `/neo-self`. */
	id: string;
	content: ContentId;
	/** Where it appears in the container (and in a snapshot). */
	target: string;
	/**
	 * The source: `staged` (a folder of the run's staging folder named like the id) or a path of `NeoSelfPaths`. The mount
	 * `memory` is read from where Memory says instead; its path here is where a restore puts it.
	 */
	from: "staged" | keyof NeoSelfPaths;
	/** A backup fails without it. */
	required: boolean;
	swap: "database" | "vault-key" | "folder" | "config";
}

export const SELF_MOUNTS: readonly SelfMount[] = [
	{
		id: "database",
		content: "database",
		target: `${SELF_TREE}/database`,
		from: "staged",
		required: true,
		swap: "database",
	},
	{
		id: "vault-key",
		content: "vault-key",
		target: `${SELF_TREE}/vault-key`,
		from: "staged",
		required: true,
		swap: "vault-key",
	},
	{
		id: "config",
		content: "config",
		target: `${SELF_TREE}/config`,
		from: "staged",
		required: false,
		swap: "config",
	},
	{
		id: "stack-projects",
		content: "stack-files",
		target: `${SELF_TREE}/stack-files/projects`,
		from: "stacksRoot",
		required: false,
		swap: "folder",
	},
	{
		id: "stack-generated",
		content: "stack-files",
		target: `${SELF_TREE}/stack-files/generated`,
		from: "stacksState",
		required: false,
		swap: "folder",
	},
	{
		id: "desktop-wallpaper",
		content: "desktop",
		target: `${SELF_TREE}/desktop/wallpaper`,
		from: "wallpaperDir",
		required: false,
		swap: "folder",
	},
	{
		id: "desktop-icons",
		content: "desktop",
		target: `${SELF_TREE}/desktop/icons`,
		from: "iconsDir",
		required: false,
		swap: "folder",
	},
	{
		id: "notes-files",
		content: "notes-files",
		target: `${SELF_TREE}/notes-files`,
		from: "notesDir",
		required: false,
		swap: "folder",
	},
	{
		id: MEMORY_MOUNT,
		content: "memory",
		target: `${SELF_TREE}/memory`,
		from: "memoryRestoredDir",
		required: false,
		swap: "folder",
	},
];

export const SelfMountId = z.enum(
	SELF_MOUNTS.map((m) => m.id) as [string, ...string[]],
);

/** The folder of a staged restore that holds the restored tree: restic writes the snapshot's absolute paths below its target. */
export const RESTORED_TREE = "neo-self";

/** Where a mount's content lies in a staged restore (`<staged>/neo-self/<target below /neo-self>`). */
export const restoredPathOf = (staged: string, mount: SelfMount): string =>
	join(staged, mount.target.replace(/^\//, ""));

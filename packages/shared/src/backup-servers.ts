import { z } from "zod";
import { HostFolderExclude } from "./backup-paths.js";
import { ServiceName } from "./stack-names.js";
import { EpochMs, noControl } from "./terminal.js";

// Other servers backed up over SSH (refine round, B6; spec sections 6a and 8 items 5, 15 and 16). neo has one key for all of them,
// the owner adds its public half on each server. Everything that reaches a remote shell is checked here first and quoted once more
// where the command is built (`packages/host/src/remote`), so a hostile name or path is a refusal here and a literal word there.

const HOSTNAME =
	/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV6 = /^(?=.*:.*:)[0-9a-f:]{2,45}$/;

/** A host name or an IP address: no user, no port, no spaces, never starting with a dash (it would be read as an option). */
export const ServerAddress = z
	.string()
	.min(1)
	.max(253)
	.toLowerCase()
	.refine((v) => HOSTNAME.test(v) || IPV6.test(v), {
		message: "must be a host name or an IP address (no user@, no port)",
	});
export type ServerAddress = z.infer<typeof ServerAddress>;

/** The login name on the server. */
export const SshUser = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/, {
	message: "must be a login name (lower case letters, digits, _ and -)",
});
export type SshUser = z.infer<typeof SshUser>;

export const ServerPort = z.number().int().min(1).max(65_535);

const MAX_REMOTE_PATH = 1024;

/** A path on the server: absolute, normalised, printable, at most 1024 characters. `/` is allowed (the browser may go up to it). */
export const RemotePath = z
	.string()
	.min(1)
	.max(MAX_REMOTE_PATH)
	.startsWith("/")
	.refine(noControl, { message: "must not contain control characters" })
	.refine(
		(value) =>
			value === "/" ||
			value
				.split("/")
				.slice(1)
				.every(
					(segment) => segment !== "" && segment !== "." && segment !== "..",
				),
		{
			message: "must be a normalised path (no '..', '.', '//' or trailing '/')",
		},
	);
export type RemotePath = z.infer<typeof RemotePath>;

/** Where rsync on the server would read the kernel's views, or `/` itself: never a folder to back up. */
const NO_BACKUP_ROOTS = ["/proc", "/sys", "/dev", "/run"] as const;

/** Characters a remote rsync expands (`-s` stops the shell, not rsync): a folder with one of them is not backed up. */
const WILDCARD = /[*?[\]]/;

/** A folder or file to back up on a server: a `RemotePath` that is not `/`, a kernel view or a name with wildcard characters. */
export const RemoteBackupPath = RemotePath.refine((value) => value !== "/", {
	message: "must not be the root of the server",
})
	.refine(
		(value) =>
			!NO_BACKUP_ROOTS.some(
				(root) => value === root || value.startsWith(`${root}/`),
			),
		{ message: "is a place a backup never reads (/proc, /sys, /dev, /run)" },
	)
	.refine((value) => !WILDCARD.test(value), {
		message:
			"must not contain the characters * ? [ ] (rsync would read them as a pattern)",
	});
export type RemoteBackupPath = z.infer<typeof RemoteBackupPath>;

/** One line a person types to run on the server before or after a backup (spec 8 item 16). */
export const RemoteCommand = z
	.string()
	.refine((value) => value.trim() !== "", { message: "must not be empty" })
	.refine((value) => value.length <= 1000, {
		message: "is longer than 1000 characters",
	})
	.refine((value) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value), {
		message: "must be one line without control characters",
	});
export type RemoteCommand = z.infer<typeof RemoteCommand>;

/** A Docker Compose project name. */
export const ComposeProjectName = z
	.string()
	.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
		message: "is not a compose project name",
	});
export type ComposeProjectName = z.infer<typeof ComposeProjectName>;

/** A Docker volume name. */
export const RemoteVolumeName = z
	.string()
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, {
		message: "is not a volume name",
	});
export type RemoteVolumeName = z.infer<typeof RemoteVolumeName>;

/** A container name as Docker takes it (also what `docker exec` and `docker stop` are given). */
export const RemoteContainerName = z
	.string()
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, {
		message: "is not a container name",
	});
export type RemoteContainerName = z.infer<typeof RemoteContainerName>;

/**
 * A label value of a container on a server, as the panel shows it: one to 100 printable characters, no control, format or
 * separator characters, nothing around it, and not `›` (item names are `<server> › <name>`). A server decides what a label says, so
 * anything else is dropped where the scan reads it.
 */
export const RemoteLabel = z
	.string()
	.min(1)
	.max(100)
	.refine((v) => v === v.trim(), {
		message: "must not start or end with space",
	})
	.refine((v) => !/[\p{C}\p{Zl}\p{Zp}]/u.test(v), {
		message: "must be printable",
	})
	.refine((v) => !v.includes("›"), { message: "must not contain ›" });
export type RemoteLabel = z.infer<typeof RemoteLabel>;

/**
 * An image reference of a container on a server, as the panel shows it (the line under a container, a project's service): one to
 * 300 characters of Docker's reference alphabet (letters, digits and `. _ / : @ + -`). Anything else (control, bidi or newline
 * characters, spaces) is dropped where the scan reads it: the image is never put into a command, but it is shown and stored.
 */
export const RemoteImage = z
	.string()
	.min(1)
	.max(300)
	.regex(/^[A-Za-z0-9._/:@+-]+$/, { message: "is not an image reference" });
export type RemoteImage = z.infer<typeof RemoteImage>;

/** What Coolify says about a project it deployed (its labels `coolify.resourceName`, `coolify.projectName`, `coolify.environmentName`). */
export const CoolifyInfo = z.strictObject({
	resource: RemoteLabel,
	project: RemoteLabel,
	environment: RemoteLabel,
});
export type CoolifyInfo = z.infer<typeof CoolifyInfo>;

/** `SHA256:` and the 43 base64 characters of OpenSSH's fingerprint. */
export const HostKeyFingerprint = z
	.string()
	.regex(/^SHA256:[A-Za-z0-9+/]{43}$/, {
		message: "is not a host key fingerprint",
	});
export type HostKeyFingerprint = z.infer<typeof HostKeyFingerprint>;

/** What the owner calls a server; item names are `<name> › Folders` and `<name> › <project>`. */
export const ServerName = z
	.string()
	.trim()
	.min(1)
	.max(60)
	.refine(noControl, { message: "must not contain control characters" })
	.refine((v) => !v.includes("›"), { message: "must not contain ›" });
export type ServerName = z.infer<typeof ServerName>;

export const ServerId = z.string().regex(/^srv-[a-f0-9]{12}$/);
export type ServerId = z.infer<typeof ServerId>;

/** The id of an item of a server: `<server id>-folders`, `<server id>-p<8 hex>` (a project) or `<server id>-c<8 hex>` (a container). */
export const serverItemGroup = (id: string): string => `server:${id}`;
export const serverOfGroup = (group: string): string | null =>
	group.startsWith("server:") ? group.slice("server:".length) : null;

/** The key neo uses on every server, and its name in the vault. */
export const BACKUP_KEY_NAME = "neo-backups";

// ---- item configuration ----

/** Folders of a server picked in the remote browser, with rsync exclude patterns. */
export const ServerFoldersConfig = z.strictObject({
	paths: z.array(RemoteBackupPath).min(1).max(50),
	excludes: z.array(HostFolderExclude).max(100),
});
export type ServerFoldersConfig = z.infer<typeof ServerFoldersConfig>;

/** A database service of a compose project on a server and whether its dump is part of the backup (the shape of a stack's). */
export const ServerDumpConfig = z.strictObject({
	service: ServiceName,
	engine: z.enum(["postgres", "mysql", "mariadb"]),
	enabled: z.boolean(),
	running: z.boolean().optional(),
	lastAt: EpochMs.nullable().optional(),
	lastBytes: z.number().int().nonnegative().nullable().optional(),
	lastError: z.string().max(500).nullable().optional(),
});
export type ServerDumpConfig = z.infer<typeof ServerDumpConfig>;

/**
 * A volume Docker named itself: 64 hex characters (a `VOLUME` of an image, a compose volume without a name, `-v /path`). Docker
 * makes a new one, with a new name, whenever the container is made again, so such a volume is told by the service and the path
 * inside the container that has it, never by its name.
 */
export const ANONYMOUS_VOLUME = /^[0-9a-f]{64}$/;

/** Where a container has a volume: the compose service (null for a container Compose did not start) and the path inside it. */
export const VolumeMount = z.strictObject({
	service: z.string().min(1).max(100).nullable(),
	path: RemotePath,
});
export type VolumeMount = z.infer<typeof VolumeMount>;

/**
 * A volume of an item. `name` and `enabled` are what is stored; the rest is read only (where the volume is mounted, and what the
 * last backup or scan saw) and ignored when saved.
 */
export const ServerVolumeConfig = z.strictObject({
	name: RemoteVolumeName,
	enabled: z.boolean(),
	mounts: z.array(VolumeMount).max(20).optional(),
	/** A backup or scan found it, and the settings of the item were not saved since. */
	isNew: z.boolean().optional(),
	/** It was not on the server at the last backup or scan. */
	gone: z.boolean().optional(),
});
export type ServerVolumeConfig = z.infer<typeof ServerVolumeConfig>;

/** A bind mount of an item: `source` and `enabled` are stored, the rest is read only, as for a volume. */
export const ServerBindConfig = z.strictObject({
	source: RemoteBackupPath,
	enabled: z.boolean(),
	isNew: z.boolean().optional(),
	gone: z.boolean().optional(),
});
export type ServerBindConfig = z.infer<typeof ServerBindConfig>;

/** What the newest backup or scan that changed an item by itself changed (read only). */
export const ServerUnitChanges = z.strictObject({
	at: EpochMs,
	lines: z.array(z.string().max(1000)).max(20),
});
export type ServerUnitChanges = z.infer<typeof ServerUnitChanges>;

/** How the panel calls a volume: its name, or for one Docker named itself what it is. */
export function volumeTitle(volume: {
	name: string;
	mounts?: readonly VolumeMount[] | undefined;
}): string {
	if (!ANONYMOUS_VOLUME.test(volume.name)) return volume.name;
	const at = volume.mounts?.[0];
	if (!at) return `Unnamed volume ${volume.name.slice(0, 12)}`;
	return at.service === null
		? `Unnamed volume at ${at.path}`
		: `Unnamed volume of ${at.service}, ${at.path}`;
}

/** The same inside a sentence: "volume app_db", "unnamed volume of web, /data". */
export function volumeWords(volume: {
	name: string;
	mounts?: readonly VolumeMount[] | undefined;
}): string {
	if (!ANONYMOUS_VOLUME.test(volume.name)) return `volume ${volume.name}`;
	const title = volumeTitle(volume);
	return title.charAt(0).toLowerCase() + title.slice(1);
}

/** What a compose project and a container started by hand have in common: volumes, bind mounts, stop, commands and dumps. */
const serverUnitFields = {
	/** Named and unnamed volumes (copied from their mount point on the server: needs root or passwordless sudo). */
	volumes: z.array(ServerVolumeConfig).max(100),
	/** Bind mounts of the project's containers that lie outside its folder. */
	bindMounts: z.array(ServerBindConfig).max(100),
	/** Read only and ignored when saved. */
	changes: ServerUnitChanges.optional(),
	/** Read only: the commands are shown only with full access on this network; each one that is set is `WITHHELD` here. */
	withheld: z.literal(true).optional(),
	stopDuringBackup: z.boolean(),
	commands: z.strictObject({
		before: RemoteCommand.optional(),
		after: RemoteCommand.optional(),
	}),
	/** Left out when saving: the stored switches stay as they are. Always present when read. */
	dumps: z.array(ServerDumpConfig).max(50).optional(),
};

/** A compose project of a server: what is copied, whether it is stopped meanwhile, the commands around the backup and its dumps. */
export const ServerProjectConfig = z.strictObject({
	project: ComposeProjectName,
	...serverUnitFields,
	/** The folder the compose file lives in (`com.docker.compose.project.working_dir`); null when unknown. */
	projectDir: z
		.strictObject({ path: RemoteBackupPath, enabled: z.boolean() })
		.nullable(),
});
export type ServerProjectConfig = z.infer<typeof ServerProjectConfig>;

/**
 * A container of a server that Compose did not start (`docker run`): the same choices as a project, without a folder. Stopping it
 * means `docker stop` and `docker start` of this container only. Its database (when its image is one) is dumped under the name
 * of the container (a dump's `service`), which a service name can hold up to 63 characters: a longer name has no dump.
 */
export const ServerContainerConfig = z.strictObject({
	container: RemoteContainerName,
	...serverUnitFields,
});
export type ServerContainerConfig = z.infer<typeof ServerContainerConfig>;

/** The longest container name whose database can be dumped (the dump is named after the container, as a service name). */
export const MAX_DUMP_CONTAINER_NAME = 63;

// ---- what a server is and what a test says ----

export const ServerRights = z.strictObject({
	/** rsync is installed on the server (required). */
	rsync: z.boolean(),
	/** `docker` answers for this user (directly or through sudo). */
	docker: z.boolean(),
	/** docker needs sudo for this user. */
	dockerSudo: z.boolean(),
	/** The SSH user is root. */
	root: z.boolean(),
	/** Passwordless sudo works. */
	sudo: z.boolean(),
});
export type ServerRights = z.infer<typeof ServerRights>;

const Shown = z.string().max(300);

// ---- the scan of a saved server (S1): what is there that is not backed up ----

/** What a scan finds: a compose project, or a container that Compose did not start. */
export const ScanKind = z.enum(["project", "container"]);
export type ScanKind = z.infer<typeof ScanKind>;

/** One thing found on a server: its kind and name (the compose project, the container name). */
export const ScanEntry = z.strictObject({
	kind: ScanKind,
	name: RemoteContainerName,
});
export type ScanEntry = z.infer<typeof ScanEntry>;

/** An entry with how to show it. */
export const ScanFound = z.strictObject({
	kind: ScanKind,
	name: RemoteContainerName,
	title: z.string().min(1).max(200),
	subtitle: z.string().max(300).nullable(),
});
export type ScanFound = z.infer<typeof ScanFound>;

/** The newest scan of a saved server, as the details show it. `new` and `ignored` follow what is backed up and ignored now. */
export const ServerScanView = z.strictObject({
	/** When it ran (also when it failed). */
	at: EpochMs,
	/** Why the last scan failed; the lists are those of the last scan that worked. */
	error: z.string().max(500).nullable(),
	/** What the last scan that worked could not do in full (a container docker would not inspect); absent when nothing. */
	warning: z.string().max(500).nullable().optional(),
	/** Found, not backed up and not ignored. */
	new: z.array(ScanFound).max(200),
	/** Ignored by the owner (shown with Undo). */
	ignored: z.array(ScanFound).max(200),
});
export type ServerScanView = z.infer<typeof ServerScanView>;

export const ServerView = z.strictObject({
	id: ServerId,
	name: ServerName,
	address: ServerAddress,
	port: ServerPort,
	user: SshUser,
	hostKey: z
		.strictObject({ type: z.string().max(64), fingerprint: HostKeyFingerprint })
		.nullable(),
	system: Shown.nullable(),
	rights: ServerRights.nullable(),
	lastTest: z
		.strictObject({
			at: EpochMs,
			ok: z.boolean(),
			error: z.string().max(500).nullable(),
		})
		.nullable(),
	/** The ids of the items of this server. */
	items: z.array(z.string().max(100)).max(200),
	/** The newest scan for things that are not backed up (null: never scanned). */
	scan: ServerScanView.nullable(),
});
export type ServerView = z.infer<typeof ServerView>;

/** A server that is saved (`id`) or one that is being added (its address and, once the owner has seen it, the key's fingerprint). */
export const ServerRef = z.union([
	z.strictObject({ id: ServerId }),
	z.strictObject({
		address: ServerAddress,
		port: ServerPort,
		user: SshUser,
		/** The fingerprint the owner looked at and trusts; without it only the host key is looked up. */
		trustedFingerprint: HostKeyFingerprint.optional(),
	}),
]);
export type ServerRef = z.infer<typeof ServerRef>;

export const ServerHostKeyState = z.enum(["new", "trusted", "changed"]);

export const ServerTestResult = z.strictObject({
	ok: z.boolean(),
	reachable: z.boolean(),
	hostKey: z
		.strictObject({
			type: z.string().max(64),
			fingerprint: HostKeyFingerprint,
			state: ServerHostKeyState,
			/** The fingerprint that is stored now (when `state` is `changed`). */
			stored: HostKeyFingerprint.nullable(),
		})
		.nullable(),
	authenticated: z.boolean().nullable(),
	system: Shown.nullable(),
	rights: ServerRights.nullable(),
	error: z.string().max(500).nullable(),
});
export type ServerTestResult = z.infer<typeof ServerTestResult>;

export const ServerPublicKey = z.strictObject({
	/** False: the key vault of this host is off (`sudo neo secrets init`). */
	available: z.boolean(),
	publicKey: z.string().max(400).nullable(),
	fingerprint: z.string().max(100).nullable(),
	/** One command that adds the key on the server. */
	command: z.string().max(600).nullable(),
});
export type ServerPublicKey = z.infer<typeof ServerPublicKey>;

export const ServerTrustInput = z.strictObject({
	id: ServerId,
	/** The fingerprint the owner looked at; the server refuses when it offers another one. */
	fingerprint: HostKeyFingerprint,
});

const ServerFields = {
	name: ServerName,
	address: ServerAddress,
	port: ServerPort,
	user: SshUser,
};

/** Most projects (and most containers) that one request adds: what a scan lists at most, so "Back up everything found" always fits. */
export const MAX_SERVER_UNITS = 200;

export const ServerAddInput = z.strictObject({
	...ServerFields,
	trustedFingerprint: HostKeyFingerprint,
	folders: ServerFoldersConfig.optional(),
	projects: z.array(ServerProjectConfig).max(MAX_SERVER_UNITS).default([]),
	containers: z.array(ServerContainerConfig).max(MAX_SERVER_UNITS).default([]),
	/** Start a first backup of every item that was added. */
	backupNow: z.boolean().default(false),
});
export type ServerAddInput = z.input<typeof ServerAddInput>;

export const ServerUpdateInput = z.strictObject({
	id: ServerId,
	name: ServerName.optional(),
	user: SshUser.optional(),
	/** A new address or port needs the fingerprint of the key found there. */
	address: ServerAddress.optional(),
	port: ServerPort.optional(),
	trustedFingerprint: HostKeyFingerprint.optional(),
});

export type ServerUpdateInput = z.infer<typeof ServerUpdateInput>;

/** More items for a saved server: its folders item (made or replaced) and compose projects (made or replaced). */
export const ServerItemsInput = z.strictObject({
	id: ServerId,
	folders: ServerFoldersConfig.optional(),
	projects: z.array(ServerProjectConfig).max(MAX_SERVER_UNITS).default([]),
	containers: z.array(ServerContainerConfig).max(MAX_SERVER_UNITS).default([]),
	backupNow: z.boolean().default(false),
});
export type ServerItemsInput = z.input<typeof ServerItemsInput>;

export const ServerRemoveInput = z.strictObject({
	id: ServerId,
	/** The server's name, typed. */
	confirm: z.string().max(200),
});

export const ServerBrowseInput = z.strictObject({
	ref: ServerRef,
	/** The folder to list; the SSH user's home when left out. */
	path: RemotePath.optional(),
});

export const ServerListing = z.strictObject({
	path: RemotePath,
	parent: RemotePath.nullable(),
	folders: z
		.array(
			z.strictObject({
				name: z.string().min(1).max(255),
				path: RemotePath,
				/** False: the SSH user cannot open it (shown greyed out). */
				readable: z.boolean(),
			}),
		)
		.max(2000),
	truncated: z.boolean(),
});
export type ServerListing = z.infer<typeof ServerListing>;

export const RemoteProjectView = z.strictObject({
	project: ComposeProjectName,
	workingDir: RemotePath.nullable(),
	services: z
		.array(
			z.strictObject({
				service: ServiceName,
				image: z.string().max(300).nullable(),
				running: z.boolean(),
			}),
		)
		.max(200),
	volumes: z
		.array(
			z.strictObject({
				name: RemoteVolumeName,
				mountpoint: RemotePath.nullable(),
			}),
		)
		.max(200),
	bindMounts: z
		.array(
			z.strictObject({ source: RemotePath, service: ServiceName.nullable() }),
		)
		.max(200),
	/** The database services among them (Postgres, MySQL, MariaDB), found with the same detection as local stacks. */
	databases: z
		.array(
			z.strictObject({
				service: ServiceName,
				engine: z.enum(["postgres", "mysql", "mariadb"]),
			}),
		)
		.max(50),
	/** Coolify's names for it (from the labels Coolify puts on what it deploys); null for a project Coolify did not make. */
	coolify: CoolifyInfo.nullable(),
	/** Coolify's own project (its containers `coolify`, `coolify-db`, ...). */
	coolifyItself: z.boolean(),
});
export type RemoteProjectView = z.infer<typeof RemoteProjectView>;

/** A container of a server that Compose did not start (`docker run`), as a scan shows it. */
export const RemoteContainerView = z.strictObject({
	name: RemoteContainerName,
	image: z.string().max(300).nullable(),
	running: z.boolean(),
	volumes: z
		.array(
			z.strictObject({
				name: RemoteVolumeName,
				mountpoint: RemotePath.nullable(),
			}),
		)
		.max(200),
	bindMounts: z.array(z.strictObject({ source: RemotePath })).max(200),
	/** The container's database when its image is one (Postgres, MySQL, MariaDB): its dump is named after the container. */
	databases: z
		.array(
			z.strictObject({
				service: ServiceName,
				engine: z.enum(["postgres", "mysql", "mariadb"]),
			}),
		)
		.max(1),
	/** Coolify's names for it (Coolify's databases and one-container apps are started with `docker run`). */
	coolify: CoolifyInfo.nullable(),
});
export type RemoteContainerView = z.infer<typeof RemoteContainerView>;

export const ServerProjectsInput = z.strictObject({ ref: ServerRef });

/** How a scanned container is called: a title, a line under it (Coolify's names, else its image) and the dimmed name. */
export function containerTitle(
	view: Pick<RemoteContainerView, "name" | "image" | "coolify">,
): { title: string; subtitle: string | null; id: string } {
	if (view.coolify)
		return {
			title: view.coolify.resource,
			subtitle: `Coolify · ${view.coolify.project} / ${view.coolify.environment}`,
			id: view.name,
		};
	return { title: view.name, subtitle: view.image, id: view.name };
}

/** The part of an item's name after `<server> › `: the Coolify name when there is one, else the container's name. */
export const containerItemLabel = (
	view: Pick<RemoteContainerView, "name" | "image" | "coolify">,
): string => containerTitle(view).title;

/** A container as found on the server, as the configuration that backs everything up (it is not stopped, no command runs). */
export function containerConfigOf(
	view: RemoteContainerView,
): ServerContainerConfig {
	return {
		container: view.name,
		volumes: view.volumes.map((v) => ({ name: v.name, enabled: true })),
		bindMounts: view.bindMounts
			.filter(
				(b) =>
					RemoteBackupPath.safeParse(b.source).success &&
					!b.source.endsWith(".sock"),
			)
			.map((b) => ({ source: b.source as never, enabled: true })),
		stopDuringBackup: false,
		commands: {},
		dumps: view.databases.map((d) => ({
			service: d.service,
			engine: d.engine,
			enabled: true,
		})),
	};
}

/** How a scanned project is called: a title, a line under it (or null) and the dimmed ID. */
export function projectTitle(
	view: Pick<RemoteProjectView, "project" | "coolify" | "coolifyItself">,
): { title: string; subtitle: string | null; id: string } {
	if (view.coolifyItself)
		return { title: "Coolify itself", subtitle: null, id: view.project };
	if (view.coolify)
		return {
			title: view.coolify.resource,
			subtitle: `Coolify · ${view.coolify.project} / ${view.coolify.environment}`,
			id: view.project,
		};
	return { title: view.project, subtitle: null, id: view.project };
}

/** The part of an item's name after `<server> › `: the Coolify name when there is one, else the compose project. */
export const projectItemLabel = (
	view: Pick<RemoteProjectView, "project" | "coolify" | "coolifyItself">,
): string => projectTitle(view).title;

/**
 * The folder of one Coolify deployment: a single level below /artifacts. Coolify deploys an app from there and removes it
 * afterwards, while the compose label `working_dir` of the app's containers keeps naming it: it is not a folder to back up.
 */
export const COOLIFY_DEPLOY_DIR = /^\/artifacts\/[A-Za-z0-9_-]+$/;

/** A Coolify resource's id as it names the compose project (and the folder below `/data/coolify`). */
const COOLIFY_UUID = /^[a-z0-9]{16,40}$/;

/**
 * Where Coolify keeps the compose file and the config of the app (or service) that a compose project belongs to, best guess first;
 * nothing for a project whose name is not a Coolify id. The names come from the server: only a strict id reaches a path.
 */
export function coolifyFolderCandidates(project: string): string[] {
	if (!COOLIFY_UUID.test(project)) return [];
	return [
		`/data/coolify/applications/${project}`,
		`/data/coolify/services/${project}`,
	];
}

/** A project as found on the server, as the configuration that backs everything up (nothing is stopped, no command runs). */
export function projectConfigOf(view: RemoteProjectView): ServerProjectConfig {
	return {
		project: view.project,
		volumes: view.volumes.map((v) => ({ name: v.name, enabled: true })),
		bindMounts: view.bindMounts
			.filter(
				(b) =>
					RemoteBackupPath.safeParse(b.source).success &&
					!b.source.endsWith(".sock"),
			)
			.map((b) => ({ source: b.source as never, enabled: true })),
		projectDir:
			view.workingDir &&
			RemoteBackupPath.safeParse(view.workingDir).success &&
			// a Coolify app's deployment folder is gone after the deploy: no folder, but the volumes and binds are still copied
			!(view.coolify && COOLIFY_DEPLOY_DIR.test(view.workingDir))
				? { path: view.workingDir as never, enabled: true }
				: null,
		stopDuringBackup: false,
		commands: {},
		dumps: view.databases.map((d) => ({
			service: d.service,
			engine: d.engine,
			enabled: true,
		})),
	};
}

export const ServerScanInput = z.strictObject({ id: ServerId });

// ---- the disks of a server (B3): one read-only `df` over SSH, numbers only ----

const DiskBytes = z.number().int().nonnegative().safe();

/** The most file systems one answer holds. */
export const MAX_SERVER_DISKS = 20;
/** The longest mount point shown (a longer one is dropped where `df` is read). */
export const MAX_DISK_MOUNT = 300;

/** One file system of a server that holds something that is backed up: where it is mounted and its sizes in bytes. */
export const ServerDisk = z.strictObject({
	mount: RemotePath.refine((value) => value.length <= MAX_DISK_MOUNT, {
		message: "is too long",
	}),
	totalBytes: DiskBytes,
	usedBytes: DiskBytes,
	freeBytes: DiskBytes,
});
export type ServerDisk = z.infer<typeof ServerDisk>;

/** The disks answer of a saved server: when it was asked, the disks and why it could not be asked (the disks are the last good ones). */
export const ServerStats = z.strictObject({
	at: EpochMs,
	error: z.string().max(500).nullable(),
	disks: z.array(ServerDisk).max(MAX_SERVER_DISKS),
});
export type ServerStats = z.infer<typeof ServerStats>;

export const ServerStatsInput = z.strictObject({ id: ServerId });

/** Back up some of what the last scan found (all of it when `names` is left out), with everything ticked as the sheet does. */
export const ServerBackUpFoundInput = z.strictObject({
	id: ServerId,
	names: z.array(ScanEntry).max(200).optional(),
	backupNow: z.boolean().default(false),
});
export type ServerBackUpFoundInput = z.input<typeof ServerBackUpFoundInput>;

export const ServerIgnoreInput = z.strictObject({
	id: ServerId,
	entry: ScanEntry,
	ignore: z.boolean(),
});

/** Folders of a server that are never restored in place: they hold the system the server runs on (restore them as a copy). */
const NO_IN_PLACE_ON_SERVER: readonly string[] = [
	"/etc",
	"/var",
	"/var/lib",
	"/mnt",
	"/media",
	"/home",
	"/root",
];
const NO_IN_PLACE_TREES_ON_SERVER: readonly string[] = [
	"/boot",
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
];

/**
 * Why a folder of a server may not be restored in place (its current content is moved aside and the backup's put in its place), or
 * null when it may. Only the folders that hold the server's system, or the homes as a whole, are refused;
 * what is inside them (`/etc/caddy`, `/srv/media`, a project folder) can be restored in place. They can always be restored as a copy.
 */
export function serverInPlaceProblem(path: string): string | null {
	if (
		NO_IN_PLACE_ON_SERVER.includes(path) ||
		NO_IN_PLACE_TREES_ON_SERVER.some(
			(root) => path === root || path.startsWith(`${root}/`),
		)
	)
		return "This is a system folder of the server; it can only be restored as a copy";
	return null;
}

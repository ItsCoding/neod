import { z } from "zod";
import { EpochMs } from "./terminal.js";

// NAS shares over NFS (4.2): the names and shapes that the helper (root, writes the systemd mount units), the storage
// service and the Disk > NAS shares page share. Every value that reaches a unit file is validated here first, and the
// unit renderer has no way to take any other text (no user-supplied mount options exist at all).

/** The name of a share: it becomes `/mnt/neo/<name>` and `mnt-neo-<name>.mount`, so it has no `-` that needs escaping. */
export const MountName = z.string().regex(/^[a-z][a-z0-9]{0,30}$/);
export type MountName = z.infer<typeof MountName>;

const DNS_NAME =
	/^(?=.{1,200}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const ALL_NUMERIC = /^[0-9]+(\.[0-9]+)*$/;
const IPV4 = /^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/;

/**
 * The NFS server: an IPv4 literal or a lower-case DNS name. A name made only of digits and dots must be a proper IPv4
 * literal (`1.2.3` or `300.1.1.1` would be read by the resolver as a number, not looked up).
 */
export const NfsServer = z
	.string()
	.regex(DNS_NAME)
	.refine(
		(value) =>
			!ALL_NUMERIC.test(value) ||
			(IPV4.test(value) &&
				value.split(".").every((part) => Number(part) < 256)),
		{ message: "must be a host name or an IPv4 address" },
	);
export type NfsServer = z.infer<typeof NfsServer>;

/** The exported path on the server: absolute, plain characters, no `.` or `..` segment, no `//`. */
export const NfsExport = z
	.string()
	.regex(/^\/[A-Za-z0-9._/-]{1,200}$/)
	.refine(
		(value) =>
			!value.includes("//") &&
			value
				.split("/")
				.slice(1)
				.every((segment, index, all) =>
					// A trailing `/` makes the last segment empty; that one is fine.
					segment === ""
						? index === all.length - 1
						: segment !== "." && segment !== "..",
				),
		{ message: "must be a plain absolute path without '..'" },
	);
export type NfsExport = z.infer<typeof NfsExport>;

/** v3 is the default: many NAS devices speak NFS up to v3 only. 4.x stays selectable for other servers. */
export const NfsVersion = z.enum(["4.2", "4.1", "4", "3"]);
export type NfsVersion = z.infer<typeof NfsVersion>;

export const NfsMountSpec = z.strictObject({
	name: MountName,
	server: NfsServer,
	export: NfsExport,
	version: NfsVersion.default("3"),
	readOnly: z.boolean(),
});
export type NfsMountSpec = z.infer<typeof NfsMountSpec>;

export const NfsMountState = z.enum([
	"mounted",
	"unmounted",
	"failed",
	"stalled",
	"missing",
]);
export type NfsMountState = z.infer<typeof NfsMountState>;

export const NfsMountStatus = z.object({
	name: MountName,
	state: NfsMountState,
	/** Epoch ms of the last change into this state, when systemd knows it. */
	since: EpochMs.nullable(),
	message: z.string().max(300).nullable(),
	freeBytes: z.number().int().nonnegative().nullable(),
	sizeBytes: z.number().int().nonnegative().nullable(),
	/**
	 * Set while `unmounted` and the automount waits: the share mounts itself on first use. Absent: somebody disconnected it (or
	 * its automount is not active).
	 */
	onDemand: z.boolean().optional(),
});
export type NfsMountStatus = z.infer<typeof NfsMountStatus>;

/** What a share is for. `docker` is accepted from the start and hidden in the UI unless the phase 3 feature `docker.nas` is on. */
export const MountPurpose = z.enum(["iso", "backups", "docker"]);
export type MountPurpose = z.infer<typeof MountPurpose>;

export const MountPurposes = z
	.array(MountPurpose)
	.max(3)
	.refine((list) => new Set(list).size === list.length, {
		message: "must not repeat a purpose",
	});

export const NasMount = z.object({
	spec: NfsMountSpec,
	purposes: MountPurposes,
	status: NfsMountStatus,
	/** A mount unit that neo-helper wrote but this neo does not know (another install, a deleted database). Left alone. */
	foreign: z.literal(true).optional(),
});
export type NasMount = z.infer<typeof NasMount>;

/**
 * A folder or file below a share: relative, plain characters, no `..` or `.` segment, no empty segment, no leading `/`.
 * The empty string is the share itself. Validation of the shape only; the server still confines it with `realpath`.
 */
export const ShareRelPath = z
	.string()
	.max(200)
	.regex(/^[A-Za-z0-9._ /-]*$/)
	.refine(
		(value) =>
			value === "" ||
			value
				.split("/")
				.every(
					(segment) => segment !== "" && segment !== "." && segment !== "..",
				),
		{ message: "must be a plain relative path without '..'" },
	);
export type ShareRelPath = z.infer<typeof ShareRelPath>;

export const StorageAddInput = z.strictObject({
	spec: NfsMountSpec,
	purposes: MountPurposes,
});
export type StorageAddInput = z.infer<typeof StorageAddInput>;

/** What `storage.mounts.update` may change. A change of the server, export, version or access needs the share free. */
export const StorageUpdateInput = z.strictObject({
	name: MountName,
	patch: z.strictObject({
		purposes: MountPurposes.optional(),
		server: NfsServer.optional(),
		export: NfsExport.optional(),
		version: NfsVersion.optional(),
		readOnly: z.boolean().optional(),
	}),
	/** Detach a busy share lazily for the remount (neo's own users still block). */
	force: z.boolean().optional(),
});
export type StorageUpdateInput = z.infer<typeof StorageUpdateInput>;

export const StorageNameInput = z.strictObject({ name: MountName });

/** `force` detaches a busy share lazily; what neo itself uses (images, backups, exports) still blocks. */
export const StorageUnmountInput = z.strictObject({
	name: MountName,
	force: z.boolean().optional(),
});

export const StorageTestInput = z.strictObject({
	server: NfsServer,
	export: NfsExport,
	version: NfsVersion.default("3"),
});
export type StorageTestInput = z.infer<typeof StorageTestInput>;

export const StorageTestResult = z.object({
	readable: z.boolean(),
	writable: z.boolean(),
	/** The owner of the files as the server shows them to this host (what a squashed user looks like), or null. */
	ownerUid: z.number().int().nonnegative().nullable(),
	freeBytes: z.number().int().nonnegative().nullable(),
	message: z.string().max(300),
});
export type StorageTestResult = z.infer<typeof StorageTestResult>;

export const StorageBrowseInput = z.strictObject({
	name: MountName,
	rel: ShareRelPath,
});
export type StorageBrowseInput = z.infer<typeof StorageBrowseInput>;

/** Where a share is mounted. Not configurable: the helper builds it from the name. */
export const MOUNT_ROOT = "/mnt/neo";
export const mountPointOf = (name: MountName): string =>
	`${MOUNT_ROOT}/${name}`;
export const mountUnitOf = (name: MountName): string => `mnt-neo-${name}.mount`;
export const automountUnitOf = (name: MountName): string =>
	`mnt-neo-${name}.automount`;

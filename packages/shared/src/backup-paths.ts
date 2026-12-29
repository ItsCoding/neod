import { z } from "zod";
import { DATA_SLOTS } from "./data-disks.js";
import { dockerStorePath } from "./docker-store.js";
import { noControl } from "./terminal.js";

// Folders of this host that a backup item may read (refine round, spec section 8 item 14). The paths are handed to a root
// container (restic, with each path bind-mounted read-only), so one rule decides what may be named: the server checks it when
// an item is made, before every run and before a restore, and the tests use the same function.

/**
 * Where a host folder item may never read from or restore into: the kernel's views, the volatile folders, neo's own state and
 * secrets (`/var/lib/neo`, `/etc/neo`, the tunnel's folder), Docker's data and the mount points of the NAS shares and removable
 * drives. A path equal to one of these or below it is refused. A folder that only contains one of them (`/var/lib`, `/mnt`, `/etc`)
 * is allowed; the backup then leaves that part out (`excludesFor`).
 */
export const DENIED_HOST_PATHS: readonly string[] = [
	"/proc",
	"/sys",
	"/dev",
	"/run",
	"/tmp",
	"/var/lib/neo",
	"/etc/neo",
	"/var/lib/neo-cloudflared",
	// the gateway's own folders: the Cloudflare DNS token (`/var/lib/neo-gateway/caddy/cf-dns-token`) and Caddy's CA and TLS private keys
	"/var/lib/neo-gateway",
	"/var/lib/neo-caddy",
	"/var/lib/docker",
	"/var/lib/containerd",
	// what a move of it left, and where it is on a data disk
	"/var/lib/containerd.neo-old",
	"/var/lib/containerd.neo-older",
	...DATA_SLOTS.map(dockerStorePath),
	"/var/lib/libvirt",
	// the encrypted state volume (STATE_MOUNT_POINT: neo.db, secret.key, Docker's data, root's home live there once the state lock
	// is on) and neo's releases
	"/srv/neo-state",
	"/opt/neo",
	"/mnt/neo",
	"/media/neo",
];

const MAX_PATH = 1024;

/** The reason a string is not a normalised absolute path of this host, or null when it is one. Never throws. */
function shapeProblem(path: string): string | null {
	if (typeof path !== "string" || path.length === 0) return "is empty";
	if (path.length > MAX_PATH) return `is longer than ${MAX_PATH} characters`;
	if (!path.startsWith("/")) return "must be an absolute path";
	if (!noControl(path)) return "must not contain control characters";
	if (path === "/") return "must not be the root of the host";
	if (path.endsWith("/")) return "must not end with a slash";
	for (const segment of path.split("/").slice(1)) {
		if (segment === "") return "must not contain an empty segment (//)";
		if (segment === "." || segment === "..")
			return "must not contain '.' or '..' segments";
	}
	return null;
}

/** `path` is `root` or below it. Both are normalised absolute paths. */
export const isUnder = (path: string, root: string): boolean =>
	path === root || path.startsWith(`${root}/`);

/**
 * True when a folder may not be backed up or restored into: anything that is not a normalised absolute path (fail closed), the
 * root of the host, and a path equal to or below `DENIED_HOST_PATHS` or one of `extraDenied` (the repository's own share mount).
 */
export function isDeniedHostPath(
	path: string,
	extraDenied: readonly string[] = [],
): boolean {
	if (shapeProblem(path) !== null) return true;
	return [...DENIED_HOST_PATHS, ...extraDenied].some((root) =>
		isUnder(path, root),
	);
}

/** The reason `isDeniedHostPath` refuses a path, in words for the owner; null when it is allowed. */
export function hostPathProblem(
	path: string,
	extraDenied: readonly string[] = [],
): string | null {
	const shape = shapeProblem(path);
	if (shape) return `The folder ${shape}`;
	const root = [...DENIED_HOST_PATHS, ...extraDenied].find((r) =>
		isUnder(path, r),
	);
	if (root) return `The folder is inside ${root}, which a backup never reads`;
	return null;
}

/**
 * A folder of this host: absolute, normalised, printable, at most 1024 characters, not `/`, no `..` segment, no trailing slash and not
 * under `DENIED_HOST_PATHS`. (A share mount the repository itself lives on is added by the server through `isDeniedHostPath`.)
 */
export const HostFolderPath = z.string().superRefine((value, ctx) => {
	const problem = hostPathProblem(value);
	if (problem) ctx.addIssue({ code: "custom", message: problem });
});
export type HostFolderPath = z.infer<typeof HostFolderPath>;

/**
 * The paths below a folder that a backup of it always leaves out: neo's own state and secrets, Docker's data, the mount points of
 * shares and drives that happen to be inside it (and `extraDenied`, the repository's own share mount).
 */
export function excludesFor(
	path: string,
	extraDenied: readonly string[] = [],
): string[] {
	return [...DENIED_HOST_PATHS, ...extraDenied].filter(
		(denied) => denied !== path && isUnder(denied, path),
	);
}

/** System folders that are never restored in place, whatever a backup holds: they are mount points or ancestors of mount points. */
const NO_IN_PLACE: readonly string[] = [
	"/etc",
	"/var",
	"/var/lib",
	"/mnt",
	"/media",
];
/** System trees: nothing below them is restored in place either. */
const NO_IN_PLACE_TREES: readonly string[] = [
	"/boot",
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
];

/**
 * Why a folder may not be restored in place (the current content moved aside, the backup written over it), or null when it may.
 * The backup of such a folder leaves parts out (`excludesFor`: neo's own state, Docker's data, share mounts), and the system
 * folders hold mount points and files the running host needs. The owner can still restore them as a copy.
 */
export function inPlaceRestoreProblem(
	path: string,
	extraDenied: readonly string[] = [],
): string | null {
	const problem = hostPathProblem(path, extraDenied);
	if (problem) return problem;
	if (
		NO_IN_PLACE.includes(path) ||
		NO_IN_PLACE_TREES.some((root) => isUnder(path, root))
	)
		return "This is a folder of the system; it can only be restored as a copy";
	const left = excludesFor(path, extraDenied)[0];
	if (left !== undefined)
		return `The folder holds ${left}, which a backup never reads; it can only be restored as a copy`;
	return null;
}

// ---- bind mounts of a stack (B8) ----

/**
 * The places a stack's bind mount is backed up from. Every other place is refused: the system's own folders hold what the running
 * host needs (and sockets, devices and secrets), and what a compose file binds there is not the owner's data. The same list the
 * stack analysis calls the usual roots of binds (`/srv`, `/mnt`, `/media`), plus the homes and `/opt`.
 */
export const BIND_BACKUP_ROOTS: readonly string[] = [
	"/srv",
	"/mnt",
	"/media",
	"/home",
	"/opt",
];

/** A name that is a path segment of a snapshot: lower-case letters, digits and dashes, 63 characters at most. */
export const BindKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, {
	message: "not the name of a bind mount",
});
export type BindKey = z.infer<typeof BindKey>;

/** FNV-1a over the UTF-8 bytes, 32 bits, as 8 hex digits. */
export function fnv1a(text: string): string {
	let hash = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

/**
 * The name a bind mount's folder has inside the stack's snapshots (`/data/_bind/<key>`): the end of the path, readable, and a hash
 * of the whole path so that two folders never share a key. Everything that reads or writes a snapshot works with the key, never
 * with a path of this host.
 */
export function bindKey(source: string): string {
	const slug = source
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		// one hyphen at each end is all there can be
		.replace(/^-|-$/g, "")
		.slice(-40)
		.replace(/^-/, "");
	return `${slug === "" ? "bind" : slug}-${fnv1a(source)}`;
}

/**
 * Why a bind mount's source may not be backed up (or restored into), in words for the owner; null when it may. The shared rule: a
 * clean absolute path, nothing the deny list names (the kernel's views, neo's own state, Docker's data, the shares and drives), no
 * folder that holds such a place (it cannot be bound whole), and only below `BIND_BACKUP_ROOTS`, never one of them as a whole.
 * The server adds what it alone knows (other items' folders) and where the path really leads.
 */
export function bindSourceProblem(
	source: string,
	extraDenied: readonly string[] = [],
	/** The places binds are backed up from; only tests give their own. */
	roots: readonly string[] = BIND_BACKUP_ROOTS,
): string | null {
	const problem = hostPathProblem(source, extraDenied);
	if (problem) return problem;
	if (roots.includes(source))
		return "The folder is a system folder; bind a folder inside it to have it backed up";
	if (!roots.some((root) => isUnder(source, root)))
		return `The folder is outside the folders a bind mount is backed up from (${roots.join(", ")})`;
	const left = excludesFor(source, extraDenied)[0];
	if (left !== undefined)
		return `The folder holds ${left}, which a backup never reads, so it cannot be backed up whole`;
	return null;
}

/** An exclude pattern the owner types: printable, one line, up to 256 characters. restic matches it against the paths in the snapshot. */
export const HostFolderExclude = z
	.string()
	.min(1)
	.max(256)
	.refine(noControl, { message: "must not contain control characters" });
export type HostFolderExclude = z.infer<typeof HostFolderExclude>;

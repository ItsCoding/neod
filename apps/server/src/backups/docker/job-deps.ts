import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { PASSWORD_SECRET } from "./settings.js";

/** What the three backup jobs work with: the stack jobs' deps plus restic's cache folder. */
export interface BackupJobDeps {
	stack: StackJobDeps;
	/** A host folder restic keeps its cache in (`NEO_RESTIC_CACHE`, default `/var/lib/neo/restic-cache`). */
	cacheDir: string;
	/** neo's restore area (`NEO_RESTORED_DIR`, default `/var/lib/neo/restored`): where a copy of a restore may be written. */
	restoredRoot: string;
	/** Tests: the size of the file system of a folder (the host's own disk is not theirs to judge). */
	statfs?: (path: string) => { capacityBytes: number; availableBytes: number };
	/** Tests: the places a stack's bind mount is backed up from, instead of `BIND_BACKUP_ROOTS`. */
	bindRoots?: readonly string[];
}

/**
 * `NEO_BIND_BACKUP_ROOTS` (folders separated by `:`): where a stack's bind mounts may be backed up from, instead of the usual /srv, /mnt,
 * /media, /home and /opt. Honoured only with NEO_HOST=mock (the end-to-end runs); the deny list and every other check still apply.
 */
export function bindRootsOf(
	env: Record<string, string | undefined> = process.env,
): { bindRoots?: readonly string[] } {
	// only the mock host: a real host keeps the fixed list
	if (env.NEO_HOST !== "mock") return {};
	const roots = (env.NEO_BIND_BACKUP_ROOTS ?? "")
		.split(":")
		.filter((r) => r.startsWith("/"));
	return roots.length > 0 ? { bindRoots: roots } : {};
}

export function envBackupJobDeps(
	env: Record<string, string | undefined> = process.env,
): BackupJobDeps {
	return {
		stack: envJobDeps(env),
		cacheDir: env.NEO_RESTIC_CACHE ?? "/var/lib/neo/restic-cache",
		restoredRoot: env.NEO_RESTORED_DIR ?? "/var/lib/neo/restored",
		...bindRootsOf(env),
	};
}

/** The repository password from the vault, read by the job itself (it is not in the job's parameters). */
export function passwordOf(deps: BackupJobDeps): string {
	const secret = deps.stack.secrets.get(PASSWORD_SECRET);
	if (!secret) throw new Error("the backup password is missing");
	return secret.reveal();
}

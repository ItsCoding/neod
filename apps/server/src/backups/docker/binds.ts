import { lstat, realpath } from "node:fs/promises";
import {
	BIND_BACKUP_ROOTS,
	bindSourceProblem,
	isUnder,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { backupStack } from "../../db/schema.js";
import { isRefusedPath, neoFolders } from "../../stacks/risk.js";
import { checkHostFolder, type RealPath } from "../folders/paths.js";

// The bind mounts of a stack (B8): host folders (or one file) that the compose file binds into its containers. A backup takes the
// ones the owner switched on, into the stack's own snapshot. What may be taken is decided here, on the server, whenever it matters:
// when the switch is set, at the start of every backup and restore, and once more inside the job (which cannot trust the server).

/** What the checks need besides the path. */
export interface BindEnv {
	/** Places no host folder may lie in besides the fixed list: the repository's own share mount. */
	denied: readonly string[];
	/** Where the stacks' project folders live (`NEO_STACKS_ROOT`): other stacks' folders hold their secrets. */
	projectsRoot: string;
	/** The places a bind is backed up from; only tests give their own. */
	roots?: readonly string[];
}

/** Why `source` may not be backed up or restored into (null: it may), from what is known without looking at the disk. */
export function bindProblem(source: string, env: BindEnv): string | null {
	// A stack may bind a folder of the login user's home (docs/storage-order.md), but a backup reads it in neod's own process and
	// the unit is shut out of /home (ProtectHome=yes): nothing there is read, so it is not a "missing folder" but not taken at all.
	// Only roots a test (or the mock host) gives may lie below /home: a real host passes none, so there the whole of /home is refused.
	const inGivenRoot = (env.roots ?? []).some(
		(root) => root.startsWith("/home/") && isUnder(source, root),
	);
	if ((source === "/home" || source.startsWith("/home/")) && !inGivenRoot)
		return "A folder in your home folder is not part of a stack backup: neod cannot read /home (to have a folder in a stack backup, keep it on a share or under /srv)";
	// one rule with the compose file's (D7): its refused places, and neo's own folders wherever neo.env puts them right now (read at
	// every call, so a change of neo.env counts). A folder that holds one of those cannot be bound whole either.
	const shared = bindSourceProblem(
		source,
		[...env.denied, ...neoFolders()],
		env.roots ?? BIND_BACKUP_ROOTS,
	);
	if (shared) return shared;
	if (isRefusedPath(source))
		return "The folder belongs to neod or to the host's system, which a backup never reads";
	// another stack's project folder (secrets, `.env`), or a folder that holds all of them
	if (isUnder(source, env.projectsRoot) || isUnder(env.projectsRoot, source))
		return "The folder is, or holds, the project folders of the stacks, which belong to the stacks themselves";
	return null;
}

/**
 * The folder to mount for `source` and what it is: the checks of `bindProblem` on the path, `checkHostFolder` (where a link leads),
 * and the same rule on the real path. A socket, a device or a pipe is not backed up: a bind of `docker.sock` is the usual one.
 * `file` is null when nothing is there and `mustExist` is off. Throws INVALID with the reason.
 */
export async function checkBind(
	source: string,
	env: BindEnv,
	opts: { mustExist?: boolean; realpath?: RealPath } = {},
): Promise<{ real: string; file: boolean | null }> {
	const problem = bindProblem(source, env);
	if (problem) throw new NeoError("INVALID", `${source}: ${problem}`);
	const real = await checkHostFolder(
		source,
		env.denied as string[],
		opts.realpath ?? realpath,
	);
	if (real !== source) {
		// where it leads must follow the same rules (a link into another item's folder)
		const again = bindProblem(real, env);
		if (again)
			throw new NeoError("INVALID", `${source} leads into ${real}: ${again}`);
	}
	let file: boolean | null = null;
	try {
		const info = await lstat(real);
		if (info.isDirectory()) file = false;
		else if (info.isFile()) file = true;
		else
			throw new NeoError(
				"INVALID",
				`${source} is neither a folder nor a regular file (a socket, a device or a pipe is not backed up)`,
			);
	} catch (error) {
		if (error instanceof NeoError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			if (opts.mustExist !== false)
				throw new NeoError("INVALID", `${source} does not exist`);
		} else if (!["EACCES", "EPERM", "ENOTDIR"].includes(code ?? ""))
			throw new NeoError("INVALID", `${source} cannot be checked`);
	}
	return { real, file };
}

/** The switches of a stack's bind mounts as the items layer stored them (`backup_stack.config.bindMounts`), well-formed entries only. */
export function storedBinds(
	db: Db,
	stackId: string,
): { source: string; enabled: boolean }[] {
	const row = db
		.select()
		.from(backupStack)
		.where(eq(backupStack.stackId, stackId))
		.get();
	const raw = (row?.config as { bindMounts?: unknown } | null)?.bindMounts;
	const out: { source: string; enabled: boolean }[] = [];
	if (Array.isArray(raw))
		for (const b of raw as Record<string, unknown>[])
			if (typeof b?.source === "string" && typeof b.enabled === "boolean")
				out.push({ source: b.source, enabled: b.enabled });
	return out;
}

import { realpath } from "node:fs/promises";
import {
	DENIED_HOST_PATHS,
	hostPathProblem,
	isDeniedHostPath,
	isUnder,
	NeoError,
} from "@neo/shared";
import { neoFolders } from "../../stacks/risk.js";

// One check for every folder of this host that reaches a root container (spec section 8 item 14): the shared rule
// (`HostFolderPath`, `isDeniedHostPath`), plus where the path really leads. The same function runs when an item is made or
// changed, in the server before every backup and restore, and again inside the job that starts the container.

export type RealPath = (path: string) => Promise<string>;

/**
 * The places a host folder may not lie in besides the fixed list: the repository's own share mount and neo's own folders wherever
 * neo.env puts them right now (read at every call). The ones below a fixed entry are left out, that rule has them already.
 * One function for the folder driver, Browse and the restore plan, so an item, its download and its restore agree.
 */
export function hostFolderDenied(share: string | null): string[] {
	const folders = neoFolders().filter(
		(folder) => !DENIED_HOST_PATHS.some((root) => isUnder(folder, root)),
	);
	return [...new Set([...(share ? [share] : []), ...folders])];
}

/**
 * The folder to mount for `path`: the path itself when nothing can be said about it from here (it may be hidden from neo's
 * sandbox), else the real path it leads to. A path that leads into a denied place through a link is refused. Throws INVALID with
 * the reason.
 */
export async function checkHostFolder(
	path: string,
	extraDenied: readonly string[] = [],
	resolve: RealPath = realpath,
): Promise<string> {
	const problem = hostPathProblem(path, extraDenied);
	if (problem) throw new NeoError("INVALID", `${path}: ${problem}`);
	let real = path;
	try {
		real = await resolve(path);
	} catch (error) {
		// missing, or not for neo to see: the container reports what it finds; anything else is not understood, so it is refused
		const code = (error as NodeJS.ErrnoException).code;
		if (!["ENOENT", "EACCES", "ENOTDIR", "EPERM"].includes(code ?? ""))
			throw new NeoError("INVALID", `${path}: the folder cannot be checked`);
	}
	if (real !== path && isDeniedHostPath(real, extraDenied))
		throw new NeoError(
			"INVALID",
			`${path} leads into ${real}, which a backup never reads`,
		);
	return real;
}

/** Drops the paths that lie inside another path of the list (that one covers them); order kept. */
export function withoutNested(paths: readonly string[]): string[] {
	const unique = [...new Set(paths)];
	return unique.filter(
		(p) => !unique.some((other) => other !== p && p.startsWith(`${other}/`)),
	);
}

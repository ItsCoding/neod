// Where a host path stands to the login user's home folder, by its text only (nothing here looks at the disk).
import { isAbsolute, normalize } from "node:path";

/** How a path stands to the login user's home: below it, the folder itself, or somebody else's home. */
export type HomeClass = "own" | "self" | "other";

/** `normalize` resolves `..`; the trailing slash goes (Docker and the check read `/a/b/` as `/a/b`). */
export const plainPath = (path: string): string =>
	normalize(path).replace(/(.)\/+$/, "$1");

/**
 * Where `path` is, seen from the login user's home folder `folder`: null when it is neither in it nor in another home. Looks at
 * the text only (after `..`), never at the disk. A link in the way is for `HomeBinds.verdict` to find.
 */
export function homeClass(folder: string, path: string): HomeClass | null {
	if (!isAbsolute(path)) return null;
	const p = plainPath(path);
	if (p === folder) return "self";
	if (p.startsWith(`${folder}/`)) return "own";
	if (p === "/home" || p.startsWith("/home/")) return "other";
	return null;
}

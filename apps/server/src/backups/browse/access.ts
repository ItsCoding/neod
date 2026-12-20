import { noControl, STACK_BINDS } from "@neo/shared";

// The rule for what may leave a backup lives in `@neo/shared` (`snapshot-access.ts`), so the Browse tab shows what the server will
// allow; the server runs it when a link is made, when it is used, when a restore is planned and again inside the restore job.
export {
	DUMPS_TREE,
	dumpSnapshotPath,
	HOST_TREE,
	type LeavingKind,
	leaveProblem,
	NEO_SAFE_TREES,
	NEO_TREE,
	STACK_BINDS,
	STACK_PROJECT,
	STACK_TREE,
} from "@neo/shared";

/**
 * The stack root a snapshot path of a stack lies in: `/data/<volume>`, `/data/_project` or `/data/_bind/<key>` (a bind mount); null
 * for anything else (`/data/_bind` alone holds the keys, not data).
 */
export function stackRootOf(path: string): string | null {
	const parts = path.split("/");
	if (parts.length < 3 || parts[1] !== "data") return null;
	if (parts[2] === "_bind")
		return parts.length >= 4 && parts[3] ? `/data/_bind/${parts[3]}` : null;
	return `/${parts[1]}/${parts[2]}`;
}

/** The key of the bind mount a stack root is (`/data/_bind/<key>`), or null for a volume or the project folder. */
export function bindKeyOfRoot(root: string): string | null {
	return root.startsWith(`${STACK_BINDS}/`)
		? root.slice(STACK_BINDS.length + 1)
		: null;
}

/** `path` below `root` without the leading slash (the root itself gives ""). */
export const relativeTo = (path: string, root: string): string =>
	path === root ? "" : path.slice(root.length + 1);

/** A path below a root that is safe for the shell script and restic: no leading slash, no empty, `.` or `..` part, no control character. */
export const isSafeRelative = (rel: string): boolean =>
	rel.length > 0 &&
	rel.length <= 4000 &&
	!rel.startsWith("/") &&
	noControl(rel) &&
	rel.split("/").every((s) => s !== "" && s !== "." && s !== "..");

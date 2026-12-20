import { RSYNC_STATS } from "@neo/host";
import { COOLIFY_DEPLOY_DIR } from "@neo/shared";
import type { ServerManifest } from "./manifest.js";
import { KEEP_LINES } from "./run-log.js";

// What rsync may complain about without failing the whole backup of a server (the rest of the copy is still a backup): files it could
// not read, and the folder of a bind mount that is gone. Everything else is a failure, as it always was: another exit code, a login or
// sudo problem, a root that cannot be read, a line this does not know, or so many files that it looks like a mount or rights problem.
// The text comes from the server (already cleaned to printable characters): a path is only ever used to compare with the item's own
// roots and to show it.

/** More skipped paths than this in one run: it is a mount or permission problem, not a few odd files. */
export const MAX_SKIPPED = 200;
/** How many skipped paths the note of a run names. */
const NAMED = 10;

/** What a run copied around: bind mounts that are gone, files that could not be read, files whose earlier copy was kept. */
export interface ReadProblems {
	/** Bind mounts and Coolify's deployment folder that are not on the server any more. */
	gone: string[];
	/** Files and folders rsync could not read (rights, a live database file, an I/O error): not copied, the mirror keeps the old one. */
	skipped: string[];
	/** Files rsync copied but could not verify: it discarded the update and kept the previous copy. */
	kept: string[];
}

/** One of rsync's "this source does not exist" lines. */
const GONE_LINE =
	/^rsync: (?:\[sender\] )?(?:link_stat|change_dir) "(.+)" failed: No such file or directory \(2\)$/;

/**
 * Why a file could not be read, as rsync words an errno: not allowed (13), the share says I/O error (5), the file is busy or locked
 * (11, 16), or it is gone (2: it vanished). Any other reason (a mount that dropped: 107, 116, ...) is not about one file.
 */
const REASON =
	"(?:Permission denied \\(13\\)|Input/output error \\(5\\)|Resource temporarily unavailable \\(11\\)|Device or resource busy \\(16\\)|No such file or directory \\(2\\))";

/**
 * The complaints about one FILE of the sender (the server); the path is in the first group. A folder that cannot be opened or listed
 * (`opendir`, `readdir`) is left out on purpose: a whole subtree would be missing, and that fails the run.
 */
const SKIP_LINES: readonly RegExp[] = [
	new RegExp(
		`^rsync: \\[sender\\] send_files failed to open "(.+)": ${REASON}$`,
	),
	new RegExp(`^rsync: \\[sender\\] read errors mapping "(.+)": ${REASON}$`),
	new RegExp(`^rsync: \\[sender\\] link_stat "(.+)" failed: ${REASON}$`),
	new RegExp(
		`^rsync: \\[sender\\] readlink_stat\\("(.+)"\\) failed: ${REASON}$`,
	),
];

/** rsync kept the previous copy of one file: its name is relative here (no leading slash). */
const KEPT_LINE = /^ERROR: (.+) failed verification -- update discarded\.$/;

/** What else may stand next to such lines: rsync's closing words, files that vanished, sudo's harmless warnings. */
const HARMLESS_LINE =
	/^(?:rsync error: some files\/attrs were not transferred|rsync warning: some files vanished|(?:rsync: \[sender\] )?file has vanished: |IO error encountered -- skipping file deletion|sudo: (?:unable to resolve host|setrlimit))/;

/** `Number of files: 4,302 (reg: 3,566, dir: 736)` of `--stats`: how many entries the copy looked at. */
const FILE_COUNT = /^Number of files: ([0-9][0-9,.]*)/;

/** `path` lies below `root`, with no `..` in it (a hostile server could print one). */
const below = (path: string, root: string): boolean =>
	path.startsWith(root === "/" ? "/" : `${root}/`) &&
	!path.split("/").includes("..");

/**
 * The problems of a copy that rsync ended with code 23, when that is all that went wrong; null when the run is a failure (or there is
 * nothing to tolerate). A skipped path must lie below one of the item's roots (a root itself, readable or not, is the whole data of
 * that root and fails the run); only a bind mount or a Coolify deployment folder may be gone.
 */
export function readProblems(
	code: number | null,
	lines: readonly string[],
	roots: ServerManifest["roots"],
	/** True for a path that is a folder (in the mirror, from an earlier copy): a missing folder is a whole subtree, not a file. */
	isFolder: (path: string) => boolean = () => false,
): ReadProblems | null {
	// a full list may have dropped a later complaint
	if (code !== 23 || lines.length >= KEEP_LINES) return null;
	const goneOk = new Set(
		roots
			.filter(
				(r) =>
					r.what === "bind" ||
					// Coolify runs a deploy from /artifacts/<deployment> and removes it afterwards, but the compose label of
					// the project still names it: that folder is gone by design, any other project folder is not
					(r.what === "project-dir" && COOLIFY_DEPLOY_DIR.test(r.path)),
			)
			.map((r) => r.path as string),
	);
	const rootPaths = roots.map((r) => r.path as string);
	const inRoots = (path: string) => rootPaths.some((r) => below(path, r));
	const gone: string[] = [];
	const skipped = new Set<string>();
	const kept = new Set<string>();
	let files: number | null = null;
	// only known lines pass: rsync words some errors without its name
	for (const line of lines) {
		const count = FILE_COUNT.exec(line)?.[1];
		if (count !== undefined) files = Number(count.replace(/[,.]/g, ""));
		if (RSYNC_STATS.test(line) || HARMLESS_LINE.test(line)) continue;
		const goneAt = GONE_LINE.exec(line)?.[1];
		if (goneAt !== undefined && goneOk.has(goneAt)) {
			if (!gone.includes(goneAt)) gone.push(goneAt);
			continue;
		}
		const keptAt = KEPT_LINE.exec(line)?.[1];
		if (keptAt !== undefined) {
			if (!inRoots(`/${keptAt}`) || isFolder(`/${keptAt}`)) return null;
			kept.add(`/${keptAt}`);
			continue;
		}
		const path =
			goneAt ??
			SKIP_LINES.map((re) => re.exec(line)?.[1]).find((p) => p !== undefined);
		if (path === undefined || !inRoots(path) || isFolder(path)) return null;
		skipped.add(path);
	}
	if (gone.length + skipped.size + kept.size === 0) return null;
	// nothing at all was there: that is a failure
	if (gone.length >= roots.length) return null;
	if (skipped.size > MAX_SKIPPED) return null;
	// without the statistics nothing says the rest was copied; with them, a copy of which every file was skipped is no backup
	if (
		skipped.size + kept.size > 0 &&
		(files === null || skipped.size + kept.size >= files)
	)
		return null;
	return { gone, skipped: [...skipped], kept: [...kept] };
}

/**
 * rsync stops deleting from the mirror in a run that had read errors ("IO error encountered -- skipping file deletion"), so what was
 * deleted on the server stays in the mirror and in the snapshot until a run without skipped files.
 */
export const DELETIONS_STAY =
	"Files deleted on the server stay in the backup until a run without skipped files.";

/** `a, b, c and 2 more`: at most ten paths, each cut. */
function named(paths: readonly string[]): string {
	const shown = paths.slice(0, NAMED).map((p) => p.slice(0, 120));
	return `${shown.join(", ")}${paths.length > NAMED ? ` and ${paths.length - NAMED} more` : ""}`;
}

/** The sentences a run says about what it left out (they become the run's note and the job's log), each short enough for a note. */
export function problemNotes(problems: ReadProblems): string[] {
	const out: string[] = [];
	if (problems.gone.length > 0)
		out.push(
			`Not on the server any more, so not copied: ${problems.gone.join(", ").slice(0, 300)}`,
		);
	const s = problems.skipped.length;
	if (s > 0)
		out.push(
			`${s} ${s === 1 ? "file was" : "files were"} not copied (could not be read): ${named(problems.skipped)}. The previous copy of them, if any, is kept. ${DELETIONS_STAY}`,
		);
	const k = problems.kept.length;
	if (k > 0)
		out.push(
			`${k} ${k === 1 ? "file" : "files"} changed while it was being copied, so the previous copy is kept: ${named(problems.kept)}`,
		);
	return out;
}

import type { DataDiskFs } from "@neo/shared";

// The check of a file system that is about to be mounted with its files. Its programs only read. A disk that was pulled out has
// something left open (a journal, on ext4 also files that were deleted while open): the kernel finishes that when it mounts the
// disk, as any computer does, and does not mount one whose journal is damaged. So such a disk is mounted once and let go again
// before it is checked. xfs_repair says with the same answer that it found something and that it left a log aside, so an xfs
// disk it says that about is always mounted once and checked again. e2fsck and xfs_repair never run without -n: a disk whose
// files are kept is not repaired.

export interface CheckDeps {
	/** `dumpe2fs -h`. */
	dumpe2fs: (
		args: string[],
	) => Promise<{ code: number | null; stdout: string }>;
	e2fsck: (args: string[]) => Promise<{ code: number | null }>;
	/** With everything it printed: one of its warnings says that there is a log it did not look at. */
	xfsRepair: (
		args: string[],
	) => Promise<{ code: number | null; warnings: string }>;
	/** Mounts the disk once where nobody sees it and lets it go; false when that did not work. */
	replay: () => Promise<boolean>;
}

/**
 * Only `errors` speaks of damage. `unfinished`: what was left open on the disk could not be finished. `unchecked`: the check
 * did not come to an answer (killed, out of memory, the program could not work); `unchecked-finished`: the same after the
 * mount had finished what was open.
 */
export type CheckVerdict =
	"sound" | "errors" | "unfinished" | "unchecked" | "unchecked-finished";

/** What `dumpe2fs -h` says: not to be read, errors recorded, or something left open that a mount finishes. */
export function ext4Superblock(out: { code: number | null; stdout: string }): {
	unread: boolean;
	errors: boolean;
	open: boolean;
} {
	const line = (name: string): string =>
		new RegExp(`^${name}:(.*)$`, "m").exec(out.stdout)?.[1] ?? "";
	return {
		unread: out.code !== 0,
		errors: line("Filesystem state").includes("error"),
		open:
			/\b(needs_recovery|orphan_present)\b/.test(line("Filesystem features")) ||
			line("First orphan inode") !== "",
	};
}

async function checkExt4(
	device: string,
	deps: CheckDeps,
): Promise<CheckVerdict> {
	const superblock = async () =>
		ext4Superblock(await deps.dumpe2fs(["-h", "--", device]));
	const before = await superblock();
	if (before.unread) return "unchecked";
	if (before.errors) return "errors";
	let unchecked: CheckVerdict = "unchecked";
	if (before.open) {
		if (!(await deps.replay())) return "unfinished";
		unchecked = "unchecked-finished";
		// The journal can carry an error that the superblock did not say yet.
		const after = await superblock();
		if (after.unread) return unchecked;
		if (after.errors) return "errors";
		if (after.open) return "unfinished";
	}
	// Never without `-n` on a disk that is kept: with a damaged journal it can delete the owner's file names.
	// `-f`: without it e2fsck reads no further than a superblock that says clean.
	const { code } = await deps.e2fsck(["-fn", "--", device]);
	// 4: errors it left as they are. Any other answer is not one about the files.
	return code === 0 ? "sound" : code === 4 ? "errors" : unchecked;
}

async function checkXfs(
	device: string,
	deps: CheckDeps,
): Promise<CheckVerdict> {
	const repair = async () => {
		const out = await deps.xfsRepair(["-n", "--", device]);
		return {
			code: out.code,
			log: out.warnings.includes("ignored because the -n option"),
		};
	};
	const first = await repair();
	if (first.code === 0) return "sound";
	if (first.code !== 1) return "unchecked";
	// 1 can be a log that was left aside. The disk is mounted once whatever was printed, as any computer does with it: the
	// words of a warning may change, and a sound disk is never to be called damaged for that. They only say what a mount
	// that does not work is told as.
	if (!(await deps.replay())) return first.log ? "unfinished" : "unchecked";
	const second = await repair();
	if (second.code === 0) return "sound";
	return second.code === 1 && !second.log ? "errors" : "unchecked-finished";
}

/** Whether neod may mount this file system with what is on it. */
export const checkFiles = (
	fsType: DataDiskFs,
	device: string,
	deps: CheckDeps,
): Promise<CheckVerdict> =>
	fsType === "ext4" ? checkExt4(device, deps) : checkXfs(device, deps);

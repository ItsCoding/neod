import type { DataDiskFs } from "@neo/shared";

// The check of a file system that is about to be mounted with its files. Its programs only read. A disk that was pulled out has
// something left open (a journal, on ext4 also files that were deleted while open): the kernel finishes that when it mounts the
// disk, as any computer does, and does not mount one whose journal is damaged. So such a disk is mounted once and let go again
// before it is checked. e2fsck and xfs_repair never run without -n: a disk whose files are kept is not repaired.

export interface CheckDeps {
	/** `dumpe2fs -h`. */
	dumpe2fs: (
		args: string[],
	) => Promise<{ code: number | null; stdout: string }>;
	e2fsck: (args: string[]) => Promise<{ code: number | null }>;
	/** With what it printed: one of its warnings says that there is a log it did not look at. */
	xfsRepair: (
		args: string[],
	) => Promise<{ code: number | null; stdout: string }>;
	/** Mounts the disk once where nobody sees it and lets it go; false when that did not work. */
	replay: () => Promise<boolean>;
}

/** `unfinished`: what was left open on the disk could not be finished. */
export type CheckVerdict = "sound" | "errors" | "unfinished";

/** What `dumpe2fs -h` says: errors recorded (or nothing to read), and something left open that a mount finishes. */
export function ext4Superblock(out: { code: number | null; stdout: string }): {
	errors: boolean;
	open: boolean;
} {
	const line = (name: string): string =>
		new RegExp(`^${name}:(.*)$`, "m").exec(out.stdout)?.[1] ?? "";
	return {
		errors: out.code !== 0 || line("Filesystem state").includes("error"),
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
	if (before.errors) return "errors";
	if (before.open) {
		if (!(await deps.replay())) return "unfinished";
		// The journal can carry an error that the superblock did not say yet.
		const after = await superblock();
		if (after.errors) return "errors";
		if (after.open) return "unfinished";
	}
	// Never without `-n` on a disk that is kept: with a damaged journal it can delete the owner's file names.
	// `-f`: without it e2fsck reads no further than a superblock that says clean.
	return (await deps.e2fsck(["-fn", "--", device])).code === 0
		? "sound"
		: "errors";
}

async function checkXfs(
	device: string,
	deps: CheckDeps,
): Promise<CheckVerdict> {
	const repair = () => deps.xfsRepair(["-n", "--", device]);
	const first = await repair();
	if (first.code === 0) return "sound";
	if (
		first.code !== 1 ||
		!first.stdout.includes("ignored because the -n option")
	)
		return "errors";
	if (!(await deps.replay())) return "unfinished";
	return (await repair()).code === 0 ? "sound" : "errors";
}

/** Whether neod may mount this file system with what is on it. */
export const checkFiles = (
	fsType: DataDiskFs,
	device: string,
	deps: CheckDeps,
): Promise<CheckVerdict> =>
	fsType === "ext4" ? checkExt4(device, deps) : checkXfs(device, deps);

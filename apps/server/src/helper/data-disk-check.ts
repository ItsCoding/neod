import type { DataDiskFs } from "@neo/shared";

// The check of a file system that is about to be mounted with its files. It reads only, after one write where there is a
// reason: a disk that was pulled out has a journal left (ext4 can also have files that were deleted while open), which any
// computer finishes when it mounts the disk, and which a read only check would report as errors.

export interface CheckDeps {
	e2fsck: (args: string[]) => Promise<{ code: number | null }>;
	/** With what it printed: one of its warnings says that there is a log it did not look at. */
	xfsRepair: (
		args: string[],
	) => Promise<{ code: number | null; stdout: string }>;
	/** Mounts the disk once where nobody sees it, which replays its log; false when it does not mount. */
	replayXfs: () => Promise<boolean>;
}

/** Whether neod may mount this file system with what is on it. */
export async function filesAreSound(
	fsType: DataDiskFs,
	device: string,
	deps: CheckDeps,
): Promise<boolean> {
	if (fsType === "ext4") {
		// Only what the journal holds is written (and deleted files that were open are let go); nothing is repaired.
		const replayed = await deps.e2fsck([
			"-p",
			"-E",
			"journal_only",
			"--",
			device,
		]);
		if (replayed.code !== 0) return false;
		// `-f`: without it e2fsck reads no further than a superblock that says clean.
		return (await deps.e2fsck(["-fn", "--", device])).code === 0;
	}
	const repair = () => deps.xfsRepair(["-n", "--", device]);
	const first = await repair();
	if (first.code === 0) return true;
	if (
		first.code !== 1 ||
		!first.stdout.includes("ignored because the -n option")
	)
		return false;
	return (await deps.replayXfs()) && (await repair()).code === 0;
}

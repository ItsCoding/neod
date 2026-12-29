import { readFile, stat } from "node:fs/promises";

// Whether a package run is going that is no unit of ours: `apt` typed in a terminal, PackageKit, a tool that calls dpkg. dpkg and apt
// lock a file for as long as they work, and the kernel lists every such lock (`/proc/locks`, readable by everybody). Only looked at,
// never taken: a lock of our own would stop the package run.

const LOCKS = ["/var/lib/dpkg/lock-frontend", "/var/lib/dpkg/lock"] as const;

export interface DpkgLockDeps {
	files?: readonly string[];
	procLocks?: string;
}

/**
 * `3: POSIX  ADVISORY  WRITE 812 fd:01:131077 0 EOF`: the kind of lock, its holder, the device (hex) and the inode. A line with `->`
 * waits for the lock, and holds nothing.
 */
const LINE =
	/^\d+: (?:POSIX|OFDLCK)\s+\S+\s+WRITE\s+-?\d+\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/;

/** Linux' own way to pack a device number, as `stat` gives it. */
const major = (dev: bigint): bigint =>
	((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
const minor = (dev: bigint): bigint =>
	(dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);

/** What cannot be read counts as not locked: this is a second look beside the units, and must not forbid every restart for ever. */
export async function dpkgLockHeld(deps: DpkgLockDeps = {}): Promise<boolean> {
	const text = await readFile(deps.procLocks ?? "/proc/locks", "utf8").catch(
		() => "",
	);
	const held = text.split("\n").flatMap((line) => {
		const at = LINE.exec(line);
		return at
			? [
					{
						major: BigInt(`0x${at[1]}`),
						minor: BigInt(`0x${at[2]}`),
						inode: BigInt(at[3] as string),
					},
				]
			: [];
	});
	if (held.length === 0) return false;
	for (const file of deps.files ?? LOCKS) {
		const info = await stat(file, { bigint: true }).catch(() => null);
		if (!info) continue;
		if (
			held.some(
				(lock) =>
					lock.inode === info.ino &&
					// a file system without a device of its own (btrfs, overlay) shows another number in each place
					(major(info.dev) === 0n ||
						(lock.major === major(info.dev) && lock.minor === minor(info.dev))),
			)
		)
			return true;
	}
	return false;
}

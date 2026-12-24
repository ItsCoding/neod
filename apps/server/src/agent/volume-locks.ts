import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SpawnStream, spawnStream } from "@neo/host";
import { NeoError } from "@neo/shared";

// One writer at a time for a volume of this box, across every process on it (box 1 may hold several sessions, a job has its own, and
// a machine's layer is made and merged by a unit, `jobs/kinds/vm-layer.ts`). The write of a volume (`safe-write.ts`), everything
// that opens a volume as a disk (define, start, copy, resize, snapshot; the bases of a qcow2 chain too, as the look finds them) and
// the check of what a machine uses hold the volume's lock, so a check and the use that follows it are not split by another write.
//
// The real lock is `flock(1)` on a file in `/var/lib/neo/locks` (`LOCK_DIR`, the folder of the app locks too: a unit sees neither the
// agent's runtime directory nor its /tmp), held by a child process that sits on the holder's pipe: the kernel drops it when the child
// ends, and the child ends when the pipe closes, whatever happens to the holder (a SIGKILL included). No lock file is ever stale;
// the files themselves are empty and left in place.
//
// THE UPDATE. An update of the box does not end the sessions that run: an agent of an earlier release keeps locking in its old folder
// (`legacyLockDir`). So an agent holds every volume in both folders (`agentLocks`); a unit cannot see the old one, and whoever asks
// for its work holds the old locks while it starts or merges (`layer-ops.ts`). The old folder can go once no release that used it
// can be updated from.

/** Takes more locks while a `hold` runs (the bases of a chain, found as it is followed); they are let go with the others. */
export type MoreLocks = (keys: readonly string[]) => Promise<void>;

export interface VolumeLocks {
	/**
	 * Runs `work` while this process holds every volume (`<pool>/<name>`) of `keys`; UNAVAILABLE when one stays busy for `waitMs`.
	 * `work` may take more with `more`. Those come out of the one order of `keys`, so two operations can wait for each other's: then
	 * one of them gives up after `waitMs` (UNAVAILABLE) and lets its locks go; nothing waits for ever.
	 */
	hold<T>(
		keys: readonly string[],
		work: (more: MoreLocks) => Promise<T>,
	): Promise<T>;
}

export const BUSY_TEXT =
	"The disk is being written or used by another operation; try again in a moment";

/** Tries to take one lock now: a way to let go of it, or null when somebody else has it. */
type TryLock = (key: string) => Promise<(() => Promise<void>) | null>;

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

function locksOf(
	tryLock: TryLock,
	waitMs: number,
	pollMs: number,
): VolumeLocks {
	return {
		async hold(keys, work) {
			const releases: Array<() => Promise<void>> = [];
			const held = new Set<string>();
			const take = async (list: readonly string[]): Promise<void> => {
				// one order for everybody: two operations that need the same two volumes cannot wait for each other
				for (const key of [...new Set(list)].sort()) {
					if (held.has(key)) continue;
					const until = Date.now() + waitMs;
					for (;;) {
						const release = await tryLock(key);
						if (release) {
							releases.push(release);
							held.add(key);
							break;
						}
						if (Date.now() >= until)
							throw new NeoError("UNAVAILABLE", BUSY_TEXT);
						await wait(pollMs);
					}
				}
			};
			try {
				await take(keys);
				return await work(take);
			} finally {
				for (const release of releases.reverse())
					await release().catch(() => {});
			}
		},
	};
}

/** Locks inside this process only (tests, the in-process agent of the dev loop). */
export function memoryLocks(
	opts: { waitMs?: number; pollMs?: number } = {},
): VolumeLocks {
	const held = new Set<string>();
	return locksOf(
		async (key) => {
			if (held.has(key)) return null;
			held.add(key);
			return async () => {
				held.delete(key);
			};
		},
		opts.waitMs ?? 5_000,
		opts.pollMs ?? 20,
	);
}

/** The file name of a key: letters and digits only and of one length, whatever the volume is called (a name can be 200 bytes). */
export const fileOf = (key: string): string =>
	`vol-${createHash("sha256").update(key).digest("hex")}.lock`;

/** Where the lock files are, for the agent and for the units of this box alike. */
export const LOCK_DIR = "/var/lib/neo/locks";

/**
 * Where agents of earlier releases lock: the agent account's runtime directory, else a directory of its own in the temporary one
 * (made 0700 by the lock itself, which refuses one that is a link or another account's: another local account could have made it
 * first).
 */
export function legacyLockDir(
	env: NodeJS.ProcessEnv = process.env,
	uid: number = process.getuid?.() ?? 0,
): string {
	const runtime = env.XDG_RUNTIME_DIR;
	return runtime?.startsWith("/")
		? join(runtime, "neo-agent-locks")
		: join(tmpdir(), `neo-agent-locks-${uid}`);
}

/** Exit status of flock when the lock is somebody else's (`-E`). */
const CONFLICT = 75;

/**
 * `sh -c` with the directory ($1) and the lock file ($2): the directory is the agent account's own, 0700, and no link (exit 2
 * otherwise). `cat` is what flock runs while it holds the lock: it answers the byte that says "I have it" and ends when its input
 * closes.
 */
export const LOCK_SCRIPT = `umask 077; mkdir -p "$1" && [ ! -L "$1" ] && [ -O "$1" ] && chmod 700 "$1" || exit 2; exec flock -x -n -E ${CONFLICT} "$2" cat`;

/** The real thing: `flock` in a child that lives as long as the lock is held. */
export function flockLocks(
	opts: {
		dir?: string;
		spawn?: SpawnStream;
		waitMs?: number;
		pollMs?: number;
	} = {},
): VolumeLocks {
	const dir = opts.dir ?? LOCK_DIR;
	const spawn = opts.spawn ?? spawnStream;
	const mine = new Set<string>();
	return locksOf(
		async (key) => {
			if (mine.has(key)) return null;
			mine.add(key);
			let release: (() => Promise<void>) | null = null;
			try {
				release = await new Promise<(() => Promise<void>) | null>(
					(resolve, reject) => {
						const child = spawn(
							"sh",
							["-c", LOCK_SCRIPT, "sh", dir, `${dir}/${fileOf(key)}`],
							{ stdin: true },
						);
						let settled = false;
						const exited = new Promise<number | null>((done) =>
							child.onExit(done),
						);
						child.stdout.once("data", () => {
							settled = true;
							resolve(async () => {
								child.stdin?.end();
								await Promise.race([exited, wait(5_000)]);
								child.kill();
							});
						});
						void exited.then((code) => {
							if (settled) return;
							settled = true;
							if (code === CONFLICT) resolve(null);
							else
								reject(
									new NeoError("UNAVAILABLE", "The disk could not be locked"),
								);
						});
						child.stdin?.on("error", () => {});
						child.stdin?.write("1");
					},
				);
				return release
					? async () => {
							try {
								await (release as () => Promise<void>)();
							} finally {
								mine.delete(key);
							}
						}
					: (mine.delete(key), null);
			} catch (error) {
				mine.delete(key);
				throw error;
			}
		},
		opts.waitMs ?? 5_000,
		opts.pollMs ?? 100,
	);
}

/** Holds every key in `first` and then in `second`: what one of them keeps out is kept out. */
export function bothLocks(
	first: VolumeLocks,
	second: VolumeLocks,
): VolumeLocks {
	return {
		hold: (keys, work) =>
			first.hold(keys, (moreFirst) =>
				second.hold(keys, (moreSecond) =>
					work(async (extra) => {
						await moreFirst(extra);
						await moreSecond(extra);
					}),
				),
			),
	};
}

// Linux boxes use the real locks; anything else (a developer's machine) keeps them inside the process.

/** What the agent holds a volume with: the box's folder, and the one of agents of earlier releases (THE UPDATE). */
export function defaultLocks(): VolumeLocks {
	return process.platform === "linux"
		? bothLocks(flockLocks(), legacyLocks())
		: memoryLocks();
}

/** What a unit of this box holds a volume with. */
export function unitLocks(): VolumeLocks {
	return process.platform === "linux" ? flockLocks() : memoryLocks();
}

/** The old folder alone: what an agent holds while a unit works for it. */
export function legacyLocks(): VolumeLocks {
	return process.platform === "linux"
		? flockLocks({ dir: legacyLockDir() })
		: memoryLocks();
}

/** The key of a volume. */
export const volumeKey = (pool: string, name: string): string =>
	`${pool}/${name}`;

import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SpawnStream, spawnStream } from "@neo/host";
import { NeoError } from "@neo/shared";

// One writer at a time for a volume of this box, across every agent process on it (box 1 may hold several sessions, and a job has its
// own). The write of a volume (`safe-write.ts`), everything that opens a volume as a disk (define, start, copy, resize, snapshot) and
// the check of what a machine uses hold the volume's lock, so a check and the use that follows it are not split by another session's
// write.
//
// The real lock is `flock(1)` on a file in the temporary directory, held by a child process that sits on the agent's pipe: the kernel
// drops it when the child ends, and the child ends when the pipe closes, whatever happens to the agent (a SIGKILL included). No
// lock file is ever stale; the files themselves are empty and left in place.

export interface VolumeLocks {
	/** Runs `work` while this process holds every volume (`<pool>/<name>`) of `keys`; UNAVAILABLE when one stays busy for `waitMs`. */
	hold<T>(keys: readonly string[], work: () => Promise<T>): Promise<T>;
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
			// one order for everybody: two operations that need the same two volumes cannot wait for each other
			const ordered = [...new Set(keys)].sort();
			const releases: Array<() => Promise<void>> = [];
			try {
				for (const key of ordered) {
					const until = Date.now() + waitMs;
					for (;;) {
						const release = await tryLock(key);
						if (release) {
							releases.push(release);
							break;
						}
						if (Date.now() >= until)
							throw new NeoError("UNAVAILABLE", BUSY_TEXT);
						await wait(pollMs);
					}
				}
				return await work();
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

/** The file name of a key: letters and digits only, whatever the volume is called. */
const fileOf = (key: string): string =>
	`vol-${Buffer.from(key).toString("hex")}.lock`;

/** Exit status of flock when the lock is somebody else's (`-E`). */
const CONFLICT = 75;

/** The real thing: `flock` in a child that lives as long as the lock is held. */
export function flockLocks(
	opts: {
		dir?: string;
		spawn?: SpawnStream;
		waitMs?: number;
		pollMs?: number;
	} = {},
): VolumeLocks {
	const dir = opts.dir ?? join(tmpdir(), "neo-agent-locks");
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
							[
								"-c",
								// `cat` is what flock runs while it holds the lock: it answers the byte that says "I have it" and ends
								// when its input closes
								`umask 077; mkdir -p "$1" || exit 2; exec flock -x -n -E ${CONFLICT} "$2" cat`,
								"sh",
								dir,
								`${dir}/${fileOf(key)}`,
							],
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

/** Linux boxes use the real lock; anything else (a developer's machine) keeps the locks inside the process. */
export function defaultLocks(): VolumeLocks {
	return process.platform === "linux" ? flockLocks() : memoryLocks();
}

/** The key of a volume. */
export const volumeKey = (pool: string, name: string): string =>
	`${pool}/${name}`;

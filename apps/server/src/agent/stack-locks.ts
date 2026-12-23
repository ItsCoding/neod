import { type SpawnStream, spawnStream } from "@neo/host";
import { NeoError } from "@neo/shared/errors";

// One writer at a time for an app of this box, across every process on it: the agent sessions that start an apply or act on a
// container or volume of the app, and the unit that carries the apply out. A second lock, shared by the applies, keeps an image
// from being removed between an apply's pull and its start.
//
// The real lock is `flock(1)` on a file in `/var/lib/neo/locks`, held by a child process that sits on the holder's pipe (as the
// volume locks do): the kernel drops it when the child ends, and the child ends when the pipe closes, however the holder ended
// (a SIGKILL, a stopped unit, a power cut). Nothing is ever stale; the files are empty and stay.

export const APP_BUSY_TEXT =
	"A deploy of this app is running; try again when it is done";
export const IMAGES_BUSY_TEXT =
	"A deploy runs on this box; try again when it is done";

export interface StackLocks {
	/** Runs `work` while this process alone holds the app `name`; CONFLICT when somebody else holds it for `waitMs`. */
	app<T>(name: string, work: () => Promise<T>, waitMs?: number): Promise<T>;
	/** `shared`: an apply, any number at once. `exclusive`: what removes images, only while no apply runs. */
	images<T>(
		mode: "shared" | "exclusive",
		work: () => Promise<T>,
		waitMs?: number,
	): Promise<T>;
}

/** For an agent without stacks: nothing to keep apart. */
export const NO_STACK_LOCKS: StackLocks = {
	app: (_name, work) => work(),
	images: (_mode, work) => work(),
};

const WAIT_MS = 5_000;
const POLL_MS = 50;
const IMAGES = "images";

/** Takes one lock now: a way to let go of it, or null when somebody else has it. */
type TryLock = (
	file: string,
	shared: boolean,
) => Promise<(() => Promise<void>) | null>;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function locksOf(tryLock: TryLock): StackLocks {
	async function hold<T>(
		file: string,
		shared: boolean,
		busy: string,
		work: () => Promise<T>,
		waitMs: number,
	): Promise<T> {
		const until = Date.now() + waitMs;
		let release = await tryLock(file, shared);
		while (!release) {
			if (Date.now() >= until) throw new NeoError("CONFLICT", busy);
			await pause(POLL_MS);
			release = await tryLock(file, shared);
		}
		try {
			return await work();
		} finally {
			await release().catch(() => {});
		}
	}
	return {
		app(name, work, waitMs = WAIT_MS) {
			// a stack name; anything else (a container's label of another program) has no app lock to share with an apply
			if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) return work();
			return hold(`app-${name}.lock`, false, APP_BUSY_TEXT, work, waitMs);
		},
		images: (mode, work, waitMs = WAIT_MS) =>
			hold(IMAGES, mode === "shared", IMAGES_BUSY_TEXT, work, waitMs),
	};
}

/** Locks inside this process only (tests, the box of the dev loop: its agent and its units share one process). */
export function memoryStackLocks(): StackLocks {
	/** -1: held alone; a number above 0: that many sharing. */
	const held = new Map<string, number>();
	return locksOf(async (file, shared) => {
		const now = held.get(file) ?? 0;
		if (shared ? now < 0 : now !== 0) return null;
		held.set(file, shared ? now + 1 : -1);
		return async () => {
			const left = shared ? (held.get(file) ?? 1) - 1 : 0;
			if (left > 0) held.set(file, left);
			else held.delete(file);
		};
	});
}

/** Exit status of flock when the lock is somebody else's (`-E`). */
const CONFLICT = 75;

/**
 * `sh -c` with the directory ($1), the lock file ($2) and `-x` or `-s` ($3): the directory is this account's own, 0700, and no
 * link (exit 2 otherwise). `cat` runs while flock holds the lock: it answers the byte that says "I have it" and ends when its
 * input closes.
 */
const LOCK_SCRIPT = `umask 077; mkdir -p "$1" && [ ! -L "$1" ] && [ -O "$1" ] && chmod 700 "$1" || exit 2; exec flock $3 -n -E ${CONFLICT} "$2" cat`;

/** The real thing: `flock` in a child that lives as long as the lock is held. */
export function flockStackLocks(
	o: { dir?: string; spawn?: SpawnStream } = {},
): StackLocks {
	const dir = o.dir ?? "/var/lib/neo/locks";
	const spawn = o.spawn ?? spawnStream;
	return locksOf(
		(file, shared) =>
			new Promise((resolve, reject) => {
				const child = spawn(
					"sh",
					[
						"-c",
						LOCK_SCRIPT,
						"sh",
						dir,
						`${dir}/${file}`,
						shared ? "-s" : "-x",
					],
					{ stdin: true },
				);
				let settled = false;
				const exited = new Promise<number | null>((done) => child.onExit(done));
				child.stdout.once("data", () => {
					settled = true;
					resolve(async () => {
						child.stdin?.end();
						await Promise.race([exited, pause(5_000)]);
						child.kill();
					});
				});
				void exited.then((code) => {
					if (settled) return;
					settled = true;
					if (code === CONFLICT) resolve(null);
					else
						reject(new NeoError("UNAVAILABLE", "The app could not be locked"));
				});
				child.stdin?.on("error", () => {});
				child.stdin?.write("1");
			}),
	);
}

/** Linux boxes use the real lock; anything else (a developer's machine) keeps the locks inside the process. */
export function defaultStackLocks(): StackLocks {
	return process.platform === "linux" ? flockStackLocks() : memoryStackLocks();
}

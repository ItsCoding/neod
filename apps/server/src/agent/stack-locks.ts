import { type SpawnStream, spawnStream } from "@neo/host";
import { NeoError } from "@neo/shared/errors";

// A unit (a deploy, a start or stop, a removal) holds its app alone, across every process of this box: the unit and the agent
// sessions that act on a container or volume of the app. Those actions share the app, so they run together as they do on box 1.
// The starts of a unit take turns on a lock of their own. A lock on the images, shared by the units that make containers, keeps
// an image from being removed between a pull and a start; the removals take turns before it, so that a refusal can say which of
// the two it is.
//
// The real lock is `flock(1)` on a file in `/var/lib/neo/locks`, held by a child process that sits on the holder's pipe (as the
// volume locks do): the kernel drops it when the child ends, and the child ends when the pipe closes, however the holder ended
// (a SIGKILL, a stopped unit, a power cut). Nothing is ever stale; the files are empty and stay.

export const APP_BUSY_TEXT =
	"This app is being changed; try again when that is done";
export const APP_IN_USE_TEXT =
	"Containers or volumes of this app are still being changed; try again when that is done";
export const IMAGES_BUSY_TEXT =
	"A deploy runs on this box; try again when it is done";
export const IMAGES_REMOVING_TEXT =
	"Images are being removed on this box; try again when that is done";

export interface StackLocks {
	/**
	 * Runs `work` while it holds the app `name`; CONFLICT when it is kept out for `waitMs`. `exclusive`: an apply, alone.
	 * `shared`: an action on a container or volume of the app, any number at once.
	 */
	app<T>(
		name: string,
		work: () => Promise<T>,
		waitMs?: number,
		mode?: "shared" | "exclusive",
	): Promise<T>;
	/** One start of an apply of `name` at a time: it looks what runs and hands over to a new unit. */
	start<T>(name: string, work: () => Promise<T>, waitMs?: number): Promise<T>;
	/** `shared`: an apply, any number at once. `exclusive`: what removes images, one at a time and only while no apply runs. */
	images<T>(
		mode: "shared" | "exclusive",
		work: () => Promise<T>,
		waitMs?: number,
	): Promise<T>;
}

/** For an agent without stacks: nothing to keep apart. */
export const NO_STACK_LOCKS: StackLocks = {
	app: (_name, work) => work(),
	start: (_name, work) => work(),
	images: (_mode, work) => work(),
};

const WAIT_MS = 5_000;
const POLL_MS = 50;
const IMAGES = "images";
const REMOVALS = "removals";
// a stack name; anything else (a container's label of another program) has no app lock to share with an apply
const STACK_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** Takes one lock now: a way to let go of it, or null when somebody else has it. */
type TryLock = (
	file: string,
	shared: boolean,
) => Promise<(() => Promise<void>) | null>;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function locksOf(tryLock: TryLock, defaultWaitMs: number): StackLocks {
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
		app(name, work, waitMs = defaultWaitMs, mode = "exclusive") {
			if (!STACK_NAME.test(name)) return work();
			const shared = mode === "shared";
			// only an apply keeps an action out; an apply is kept out by the actions
			const busy = shared ? APP_BUSY_TEXT : APP_IN_USE_TEXT;
			return hold(`app-${name}.lock`, shared, busy, work, waitMs);
		},
		start(name, work, waitMs = defaultWaitMs) {
			if (!STACK_NAME.test(name)) return work();
			return hold(`start-${name}.lock`, false, APP_BUSY_TEXT, work, waitMs);
		},
		images(mode, work, waitMs = defaultWaitMs) {
			// only a removal holds the images alone
			if (mode === "shared")
				return hold(IMAGES, true, IMAGES_REMOVING_TEXT, work, waitMs);
			// one removal at a time: whoever keeps it off the images after that is an apply
			return hold(
				REMOVALS,
				false,
				IMAGES_REMOVING_TEXT,
				() => hold(IMAGES, false, IMAGES_BUSY_TEXT, work, waitMs),
				waitMs,
			);
		},
	};
}

/** Locks inside this process only (tests, the box of the dev loop: its agent and its units share one process). */
export function memoryStackLocks(o: { waitMs?: number } = {}): StackLocks {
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
	}, o.waitMs ?? WAIT_MS);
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
		WAIT_MS,
	);
}

/** Linux boxes use the real lock; anything else (a developer's machine) keeps the locks inside the process. */
export function defaultStackLocks(): StackLocks {
	return process.platform === "linux" ? flockStackLocks() : memoryStackLocks();
}

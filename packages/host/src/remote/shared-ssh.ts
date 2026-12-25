import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import type { ServerHold } from "../ports.js";
import { runtimeBase, SAFE_PATH, SERVER_ALIAS } from "./server-ssh.js";

// One shared connection for each saved server that something holds, by OpenSSH's connection multiplexing (ssh_config(5),
// ControlMaster and ControlPath): one ssh, the master, signs in by the rules of every other ssh of neod and listens on a
// control socket in a private folder; scripts, transcript reads, the events listener and the forward are further channels of it,
// each asked for by a short ssh of its own, a follower.
//
// A follower must never sign in by itself. OpenSSH falls back to a connection of its own when the control socket is missing or
// dead, and also when the master cannot open the channel ("will fall back to connecting normally", ssh_config(5); `ssh.c` goes
// on to connect when `muxclient` returns). So a follower gets a config of its own that cannot connect: its ProxyCommand fails,
// no host key is trusted and no way to authenticate is offered.

/**
 * The longest control socket path: `sun_path` holds 104 bytes with the closing zero on macOS (108 on Linux), and ssh binds
 * `<path>.<16 characters>` before it links the socket to its name (`mux.c`, `muxserver_listen`).
 */
export const CONTROL_PATH_MAX = 103 - 17;
/** Channels with a session at once on one connection: sshd's `MaxSessions` is 10, and the master holds one itself. */
export const MAX_CHANNELS = 8;
/** How long a call waits for a free channel. */
export const CHANNEL_WAIT_MS = 30_000;
/** What the master's own command prints first: ssh makes the control socket before it opens that session. */
export const SHARED_READY = "neod-mux:ready";
/** It then ends with its standard input, so that the connection of a neod that died closes by itself. */
export const SHARED_MASTER_SCRIPT = `echo ${SHARED_READY}; exec cat >/dev/null`;

const FOLLOWER_OPTIONS = [
	// never reached: the ProxyCommand stands in for any connection
	"HostName follower.invalid",
	"ControlMaster no",
	"ProxyCommand false",
	"StrictHostKeyChecking yes",
	"UserKnownHostsFile /dev/null",
	"GlobalKnownHostsFile /dev/null",
	"IdentityFile none",
	"IdentitiesOnly yes",
	"IdentityAgent none",
	"BatchMode yes",
	"PubkeyAuthentication no",
	"PasswordAuthentication no",
	"KbdInteractiveAuthentication no",
	"GSSAPIAuthentication no",
	"HostbasedAuthentication no",
	"PermitLocalCommand no",
	"ForwardAgent no",
	"ForwardX11 no",
	"EscapeChar none",
	"LogLevel ERROR",
];

/** The config of a follower: it can use the control socket and nothing else. */
export function followerConfig(socket: string): string {
	return [
		`Host ${SERVER_ALIAS}`,
		`  ControlPath ${socket}`,
		...FOLLOWER_OPTIONS.map((line) => `  ${line}`),
		"",
	].join("\n");
}

/** One command over the shared connection; `remote` is a string the remote shell reads (`remoteCommand`). */
export const followerArgs = (configFile: string, remote: string): string[] => [
	"-F",
	configFile,
	"-T",
	"--",
	SERVER_ALIAS,
	remote,
];

/** Asks the master to add or drop a local forward (`ssh -O`, which fails without a master and connects nowhere). */
export const forwardArgs = (
	configFile: string,
	op: "forward" | "cancel",
	forward: string,
): string[] => ["-F", configFile, "-O", op, "-L", forward, "--", SERVER_ALIAS];

/** The master's ssh, once it listens. */
export interface SharedMaster {
	/** Resolves when its ssh has ended and its files are gone. */
	ended: Promise<void>;
	kill(): void;
	/** `text` without a saved password this sign-in was given. */
	scrub(text: string): string;
}

/** One use of the shared connection. */
export interface SharedLine {
	/** `-F` of a follower. */
	configFile: string;
	/** Resolves when this connection is over. */
	ended: Promise<void>;
	scrub(text: string): string;
	/** Lets go; safe to call twice. */
	release(): void;
}

export interface SharedSshOptions {
	/** Signs in and starts the master on `socket`; rejects with why not, in neod's words. `stop` aborts when neod stops. */
	start(
		target: string,
		socket: string,
		stop: AbortSignal,
	): Promise<SharedMaster>;
	/** What a call is told while the connection is down. */
	away(target: string): Error;
	/** Where the private folders are made (default: `RUNTIME_DIRECTORY`, else the temp folder). */
	baseDir?: string;
	maxChannels?: number;
	channelWaitMs?: number;
}

/** One master, from the start of its sign-in to the end of its ssh. */
interface Link {
	opened: Promise<{ master: SharedMaster; configFile: string }>;
	up?: { master: SharedMaster; configFile: string };
	/** Let go of while it was signing in: it is ended as soon as it is in. */
	stale: boolean;
	over: boolean;
	ended: Promise<void>;
	finish(): void;
	stop: AbortController;
	channels: number;
	/** Calls that wait for a channel: told true with a free one, false when the connection is over. */
	waiting: Array<(free: boolean) => void>;
}

interface Entry {
	/** Holds of a service (`hold`): while there is one, a call never starts the connection by itself. */
	holds: number;
	/** Calls and forwards that run. */
	uses: number;
	link?: Link;
}

const once = (fn: () => void): (() => void) => {
	let done = false;
	return () => {
		if (done) return;
		done = true;
		fn();
	};
};

/** `work`, or the reason of `signal` as soon as it aborts; the work itself goes on. */
function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		if (signal.aborted) return abort();
		signal.addEventListener("abort", abort, { once: true });
		work
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}

export function createSharedSsh(options: SharedSshOptions) {
	const entries = new Map<string, Entry>();
	/** Every master that may still run, also one that nobody can reach any more. */
	const links = new Set<Link>();
	const maxChannels = options.maxChannels ?? MAX_CHANNELS;
	let stopping = false;

	const entryOf = (target: string): Entry => {
		let entry = entries.get(target);
		if (!entry) {
			entry = { holds: 0, uses: 0 };
			entries.set(target, entry);
		}
		return entry;
	};

	function forget(target: string, entry: Entry): void {
		if (
			entry.holds === 0 &&
			entry.uses === 0 &&
			!entry.link &&
			entries.get(target) === entry
		)
			entries.delete(target);
	}

	/** The end of a connection nobody needs. One that is still signing in is seen through first (design D5b: never cut). */
	function maybeClose(target: string, entry: Entry): void {
		if (entry.holds > 0 || entry.uses > 0) return;
		const link = entry.link;
		if (link?.up) {
			entry.link = undefined;
			link.up.master.kill();
		}
		forget(target, entry);
	}

	function over(target: string, entry: Entry, link: Link): void {
		if (link.over) return;
		link.over = true;
		links.delete(link);
		if (entry.link === link) entry.link = undefined;
		for (const next of link.waiting.splice(0)) next(false);
		link.finish();
		forget(target, entry);
	}

	function open(target: string, entry: Entry): Link {
		let finish: () => void = () => {};
		const link: Link = {
			opened: undefined as unknown as Link["opened"],
			stale: false,
			over: false,
			ended: new Promise<void>((resolve) => {
				finish = resolve;
			}),
			finish: () => finish(),
			stop: new AbortController(),
			channels: 0,
			waiting: [],
		};
		links.add(link);
		let dir: string | undefined;
		const remove = async () => {
			if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
		};
		link.opened = (async () => {
			try {
				dir = await mkdtemp(join(runtimeBase(options.baseDir), "neo-mux-"));
				const socket = join(dir, "s");
				if (!SAFE_PATH.test(socket) || socket.length > CONTROL_PATH_MAX)
					throw new NeoError(
						"UNAVAILABLE",
						"neod cannot make its control socket: the path of its runtime folder is too long or has characters ssh cannot use",
					);
				const configFile = join(dir, "follow");
				await writeFile(configFile, followerConfig(socket), {
					flag: "wx",
					mode: 0o600,
				});
				const master = await options.start(target, socket, link.stop.signal);
				const up = { master, configFile };
				link.up = up;
				void master.ended.then(async () => {
					await remove();
					over(target, entry, link);
				});
				// let go of while it signed in
				if (link.stale || stopping || (entry.holds === 0 && entry.uses === 0)) {
					if (entry.link === link) entry.link = undefined;
					master.kill();
				}
				return up;
			} catch (error) {
				await remove();
				over(target, entry, link);
				throw error;
			}
		})();
		// whoever awaits it is told; a start that nobody awaits any more is not an unhandled rejection
		link.opened.catch(() => {});
		return link;
	}

	/** The connection of a target, started when it has none. */
	async function connected(
		target: string,
		entry: Entry,
		signal?: AbortSignal,
	): Promise<{ link: Link; configFile: string; master: SharedMaster }> {
		if (stopping) throw new NeoError("UNAVAILABLE", "neod is stopping");
		entry.link ??= open(target, entry);
		const link = entry.link;
		const up = await unlessAborted(link.opened, signal);
		if (link.over || link.stale) throw options.away(target);
		return { link, ...up };
	}

	/** Takes a use of the target; with `mayConnect` false a held target that is down is refused. */
	async function use(
		target: string,
		mayConnect: boolean,
		signal?: AbortSignal,
	) {
		signal?.throwIfAborted();
		const entry = entryOf(target);
		// its holder decides when to sign in again (with its growing pauses): a call only takes what is there or on its way
		if (!mayConnect && entry.holds > 0 && !entry.link)
			throw options.away(target);
		entry.uses += 1;
		const done = once(() => {
			entry.uses -= 1;
			maybeClose(target, entry);
		});
		try {
			return { ...(await connected(target, entry, signal)), done };
		} catch (error) {
			done();
			throw error;
		}
	}

	/** One of the channels of a connection, waiting in line for it. */
	function channelOf(
		target: string,
		link: Link,
		signal?: AbortSignal,
	): Promise<void> {
		if (link.channels < maxChannels) {
			link.channels += 1;
			return Promise.resolve();
		}
		return new Promise((resolve, reject) => {
			const leave = (error: unknown) => {
				const at = link.waiting.indexOf(next);
				if (at >= 0) link.waiting.splice(at, 1);
				done();
				reject(error);
			};
			const next = (free: boolean) => {
				done();
				if (free) resolve();
				else reject(options.away(target));
			};
			const timer = setTimeout(
				() =>
					leave(
						new NeoError(
							"UNAVAILABLE",
							"Too much runs on the server at once. Try again in a moment.",
						),
					),
				options.channelWaitMs ?? CHANNEL_WAIT_MS,
			);
			timer.unref?.();
			const abort = () => leave(signal?.reason);
			const done = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
			};
			signal?.addEventListener("abort", abort, { once: true });
			link.waiting.push(next);
		});
	}

	return {
		/** Whether something holds or uses the target's connection: then every ssh of it goes over that connection. */
		active(target: string): boolean {
			const entry = entries.get(target);
			return entry !== undefined && entry.holds + entry.uses > 0;
		},

		/** One hold of a service (reference counted): it keeps the connection, and `connect` is how it signs in. */
		hold(target: string): ServerHold {
			const entry = entryOf(target);
			entry.holds += 1;
			let released = false;
			return {
				async connect() {
					if (released) throw options.away(target);
					await connected(target, entry);
				},
				release() {
					if (released) return;
					released = true;
					entry.holds -= 1;
					maybeClose(target, entry);
				},
			};
		},

		/** A channel for one command. */
		async channel(target: string, signal?: AbortSignal): Promise<SharedLine> {
			const { link, configFile, master, done } = await use(
				target,
				false,
				signal,
			);
			try {
				await channelOf(target, link, signal);
				if (link.over) throw options.away(target);
			} catch (error) {
				done();
				throw error;
			}
			return {
				configFile,
				ended: link.ended,
				scrub: master.scrub,
				release: once(() => {
					const next = link.waiting.shift();
					if (next) next(true);
					else link.channels -= 1;
					done();
				}),
			};
		},

		/** The connection for a forward, which opens no session: somebody asked for it, so it may sign in. */
		async forward(target: string): Promise<SharedLine> {
			const { link, configFile, master, done } = await use(target, true);
			return {
				configFile,
				ended: link.ended,
				scrub: master.scrub,
				release: done,
			};
		},

		/**
		 * Ends the connection now (the server's settings or key line changed, or it is gone); holders connect anew. `unlessHeld`:
		 * not while somebody holds it.
		 */
		reset(target: string, { unlessHeld = false } = {}): void {
			const entry = entries.get(target);
			const link = entry?.link;
			if (!entry || !link || (unlessHeld && entry.holds > 0)) return;
			entry.link = undefined;
			if (link.up) link.up.master.kill();
			else link.stale = true;
		},

		/** neod is stopping: every master ends and nothing is started any more. */
		async drain(): Promise<void> {
			stopping = true;
			const open = [...links];
			for (const link of open) {
				link.stop.abort();
				link.up?.master.kill();
			}
			await Promise.all(open.map((link) => link.ended));
		},
	};
}

export type SharedSsh = ReturnType<typeof createSharedSsh>;

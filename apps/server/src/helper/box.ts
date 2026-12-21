import { randomBytes } from "node:crypto";
import {
	chmod,
	lstat,
	readFile,
	rename,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { FIXED, LIMITS, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * The operations that only make sense on a box (a second server with the worker role of the installer):
 *
 * - `system.poweroff`: asks systemd to switch the host off (`systemctl --no-block poweroff`), at most once a minute.
 * - `box.release`: lets box 1 go. It deletes `agent.keys` and `terminal.keys` (and the kept-aside terminal key) in the box's ssh
 *   folder, which is the only way in for box 1; nothing on the box is stopped. The folder is root's and neo cannot write it.
 * - `box.terminal.set`: the terminal switch. Off moves box 1's terminal key line out of `terminal.keys` into
 *   `terminal.keys.off` (which sshd does not read); on moves it back. The caller gives no key and no path: the only line that can
 *   ever come back is the one the installer wrote, so a compromised agent session cannot give box 1 a shell it did not have.
 *
 * All are refused on a host that is not a worker, so a panel's helper cannot be asked to switch its own host off or to
 * delete keys. The role is read from neo.env (`NEO_ROLE=worker`), which the installer writes and only root can change. No
 * path or command comes from the caller.
 */

/** The two files that open a box to box 1; no other file is ever deleted (but for the stash below). */
export const BOX_KEY_FILES = ["agent.keys", "terminal.keys"] as const;
/** Where the terminal key line waits while the terminal is off. sshd's `AuthorizedKeysFile` does not name it. */
export const BOX_TERMINAL_STASH = "terminal.keys.off";

/** What the installer writes for box 1's terminal key (install/lib.sh, `neo_terminal_keys_text`). */
const TERMINAL_KEY_LINE =
	/^restrict,pty,port-forwarding,from="[A-Za-z0-9.:,/*?!-]{1,200}" ssh-ed25519 [A-Za-z0-9+/]{40,100}={0,2} neo-box-terminal$/;
const KEY_FILE_MAX_BYTES = 16 * 1024;

export interface BoxOpsDeps {
	/** `/etc/neo/neo.env`; tests name another file. */
	envFile?: string;
	/** `/etc/neo/ssh`; tests name another folder. */
	sshDir?: string;
	/** The owner the ssh folder must have (default 0, root); tests use their own user. */
	ownerUid?: number;
	systemctl?: string;
	run?: RunChild;
	now?: () => number;
	/** `system.poweroff` at most this often (default one minute). */
	poweroffMinGapMs?: number;
}

export const defaultBoxOpsDeps = (): BoxOpsDeps => ({});

const NOT_A_BOX = "This host is not a box";

export function createBoxModule(deps: BoxOpsDeps = {}): OpsModule & {
	ops: Pick<Handlers, "system.poweroff" | "box.release" | "box.terminal.set">;
} {
	const envFile = deps.envFile ?? FIXED.neoEnv;
	const sshDir = deps.sshDir ?? FIXED.boxSshDir;
	const ownerUid = deps.ownerUid ?? 0;
	const systemctl = deps.systemctl ?? FIXED.systemctl;
	const run = deps.run ?? runChild;
	const now = deps.now ?? Date.now;
	const gap = deps.poweroffMinGapMs ?? LIMITS.rebootMinGapMs;
	let lastPoweroff = Number.NEGATIVE_INFINITY;

	/** The host is a worker when neo.env says so (read fresh: the installer may have changed it). */
	async function requireBox(): Promise<void> {
		let text: string;
		try {
			text = (await readFile(envFile, "utf8")).slice(0, 64 * 1024);
		} catch {
			throw new NeoError("FORBIDDEN", NOT_A_BOX);
		}
		if (!text.split("\n").some((line) => line.trim() === "NEO_ROLE=worker"))
			throw new NeoError("FORBIDDEN", NOT_A_BOX);
	}

	/** The folder is a real folder of root's: a link or another owner means someone changed it, and nothing is touched. */
	async function requireFolder(): Promise<void> {
		const folder = await lstat(sshDir).catch(() => null);
		if (!folder?.isDirectory() || folder.uid !== ownerUid)
			throw new NeoError(
				"UNAVAILABLE",
				"The folder of the box's keys is not as the installer left it",
			);
	}

	const NOT_AS_INSTALLED = "A key file is not as the installer left it";

	/** The text of a key file that is a plain file of the right owner and size; null when it is not there. */
	async function readKeyFile(name: string): Promise<string | null> {
		const path = join(sshDir, name);
		const info = await lstat(path).catch(() => null);
		if (info === null) return null;
		if (
			!info.isFile() ||
			info.uid !== ownerUid ||
			info.size > KEY_FILE_MAX_BYTES
		)
			throw new NeoError("UNAVAILABLE", NOT_AS_INSTALLED);
		return await readFile(path, "utf8");
	}

	/** Writes a file whole or not at all (a new name in the same folder, then a rename over the old one). */
	async function putKeyFile(
		name: string,
		text: string,
		mode: number,
	): Promise<void> {
		const path = join(sshDir, name);
		// A name of its own for every write (never a fixed `<file>.new`): nothing that is already there, a link included, is reused.
		const next = `${path}.new-${randomBytes(6).toString("hex")}`;
		try {
			await writeFile(next, text, { flag: "wx", mode });
			await chmod(next, mode);
			await rename(next, path);
		} catch (error) {
			await unlink(next).catch(() => {});
			throw error;
		}
	}

	/** The reads and writes of the key files are a read-modify-write: one at a time, so two switches cannot lose the key line. */
	let keyFileQueue: Promise<unknown> = Promise.resolve();
	function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
		const run = keyFileQueue.then(task, task);
		keyFileQueue = run.catch(() => {});
		return run;
	}

	/** Comment lines and the (at most one) key line of a terminal key file; anything else makes the file "not as installed". */
	function splitKeyFile(text: string): { comments: string[]; keys: string[] } {
		const comments: string[] = [];
		const keys: string[] = [];
		for (const line of text.split("\n")) {
			if (line.trim() === "") continue;
			if (line.startsWith("#")) comments.push(line);
			else if (TERMINAL_KEY_LINE.test(line)) keys.push(line);
			else throw new NeoError("UNAVAILABLE", NOT_AS_INSTALLED);
		}
		if (keys.length > 1) throw new NeoError("UNAVAILABLE", NOT_AS_INSTALLED);
		return { comments, keys };
	}

	const split = (
		text: string | null,
	): { comments: string[]; keys: string[] } =>
		text === null ? { comments: [], keys: [] } : splitKeyFile(text);

	const joined = (lines: string[]): string =>
		lines.length === 0 ? "" : `${lines.join("\n")}\n`;

	return {
		unitNames: [],
		ops: {
			async "system.poweroff"() {
				await requireBox();
				if (now() - lastPoweroff < gap)
					throw new NeoError(
						"UNAVAILABLE",
						"A switch-off was asked for a moment ago",
					);
				lastPoweroff = now();
				const out = await run({
					file: systemctl,
					args: ["--no-pager", "--no-ask-password", "--no-block", "poweroff"],
					timeoutMs: LIMITS.systemctlTimeoutMs,
					maxOutputBytes: 64 * 1024,
					label: "systemctl",
				});
				if (out.code !== 0)
					throw new NeoError(
						"UNAVAILABLE",
						"systemd did not accept the switch-off",
					);
				return { ok: true as const };
			},

			"box.release": () =>
				oneAtATime(async () => {
					await requireBox();
					await requireFolder();
					for (const name of [...BOX_KEY_FILES, BOX_TERMINAL_STASH]) {
						try {
							// unlink removes a link itself and never follows it
							await unlink(join(sshDir, name));
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT")
								throw new NeoError(
									"UNAVAILABLE",
									"A key file could not be removed",
								);
						}
					}
					return { ok: true as const };
				}),

			"box.terminal.set": (args) =>
				oneAtATime(async () => {
					await requireBox();
					await requireFolder();
					const live = split(await readKeyFile("terminal.keys"));
					const kept = split(await readKeyFile(BOX_TERMINAL_STASH));
					if (!args.enabled) {
						// The key is kept aside first: a stop in between leaves it in both files (on), never in neither.
						if (live.keys.length === 0) return { ok: true as const };
						await putKeyFile(BOX_TERMINAL_STASH, joined(live.keys), 0o600);
						await putKeyFile("terminal.keys", joined(live.comments), 0o644);
						return { ok: true as const };
					}
					if (live.keys.length > 0) {
						await unlink(join(sshDir, BOX_TERMINAL_STASH)).catch(() => {});
						return { ok: true as const };
					}
					if (kept.keys.length === 0)
						throw new NeoError(
							"UNAVAILABLE",
							"This box has no terminal key to switch on. Add the box again to get one",
						);
					await putKeyFile(
						"terminal.keys",
						joined([...live.comments, ...kept.keys]),
						0o644,
					);
					await unlink(join(sshDir, BOX_TERMINAL_STASH)).catch(() => {});
					return { ok: true as const };
				}),
		},
	};
}

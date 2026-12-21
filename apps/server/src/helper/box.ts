import { lstat, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { FIXED, LIMITS, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * The two operations that only make sense on a box (a second server with the worker role of the installer):
 *
 * - `system.poweroff`: asks systemd to switch the host off (`systemctl --no-block poweroff`), at most once a minute.
 * - `box.release`: lets box 1 go. It deletes `agent.keys` and `terminal.keys` in the box's ssh folder, which is the only way in
 *   for box 1; nothing on the box is stopped. The folder is root's and neo cannot write it.
 *
 * Both are refused on a host that is not a worker, so a panel's helper cannot be asked to switch its own host off or to
 * delete keys. The role is read from neo.env (`NEO_ROLE=worker`), which the installer writes and only root can change. No
 * path or command comes from the caller.
 */

/** The two files that open a box to box 1; no other file is ever deleted. */
export const BOX_KEY_FILES = ["agent.keys", "terminal.keys"] as const;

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
	ops: Pick<Handlers, "system.poweroff" | "box.release">;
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

			async "box.release"() {
				await requireBox();
				// The folder is a real folder of root's: a link or another owner means someone changed it, and nothing is deleted.
				const folder = await lstat(sshDir).catch(() => null);
				if (!folder?.isDirectory() || folder.uid !== ownerUid)
					throw new NeoError(
						"UNAVAILABLE",
						"The folder of the box's keys is not as the installer left it",
					);
				for (const name of BOX_KEY_FILES) {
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
			},
		},
	};
}

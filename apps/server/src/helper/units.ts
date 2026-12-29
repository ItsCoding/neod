import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	chmod,
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	rename,
	rmdir,
	unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { NeoError } from "@neo/shared";
import { FIXED, LIMITS, type RunChild, runChild } from "./limits.js";

// The one place where the helper writes systemd unit files (R-B2 hook of the block-storage add-on). Nothing outside
// this file writes under /etc/systemd/system. A module (the mounts of 4.2a, later others) gets a store that is bound
// to its own allow-list of unit names: a name outside the list is refused before any path is built, a file that does
// not carry the marker is never overwritten or removed, and a file is written whole or not at all.

/** The first line of every unit the helper writes. A unit without it is somebody else's and is left alone. */
export const UNIT_MARKER = "# written by neo-helper";
const MAX_UNIT_BYTES = 16 * 1024;
const MAX_NAME_CHARS = 100;

export interface UnitStoreOptions {
	/** `/etc/systemd/system`; tests use a temporary directory. */
	dir: string;
	/**
	 * With the state lock the units carry share names, so they must not be left on the readable root. Then `dir` is tmpfs
	 * (`/run/systemd/system`: what systemd loads now) and `persistDir` a folder of the encrypted volume (what is copied back to
	 * `dir` after the next unlock). The persistent copy is the one that is read and listed; a unit is written to both and removed
	 * from both. Nothing is written to /etc/systemd/system and nothing is enabled (an enable leaves a link with the share's
	 * name there): `enableNow` only starts the unit, `disableNow` only stops it.
	 */
	persistDir?: string;
	/** Anchored patterns of the unit names this module may touch (`^...$`). */
	allow: RegExp[];
	/** Runs `systemctl`; default the child runner. */
	run?: RunChild;
	/** The `systemctl` binary; a fixed path. */
	systemctl?: string;
	timeoutMs?: number;
}

export interface UnitStore {
	writeOwnedUnit(name: string, content: string): Promise<void>;
	/** Removes a unit written by the helper; `false` when there was none. */
	removeOwnedUnit(name: string): Promise<boolean>;
	/** The content of a unit the helper wrote, or null when absent or not ours. */
	readOwnedUnit(name: string): Promise<string | null>;
	/** Names of the units of this module that exist (ours or not). */
	listUnits(): Promise<string[]>;
	enableNow(name: string): Promise<void>;
	disableNow(name: string): Promise<void>;
	/** Whether systemd starts it by itself (at a start of the host, or with its device); what runs now goes on as it is. */
	setEnabled(name: string, on: boolean): Promise<void>;
	start(name: string): Promise<void>;
	/** Stops units in one `systemctl` call, so systemd orders them. */
	stop(names: string[]): Promise<void>;
	daemonReload(): Promise<void>;
	/** `systemctl show` of properties of one unit, as a map. */
	show(name: string, properties: string[]): Promise<Record<string, string>>;
	/** Whether `name` is one this module may touch. */
	owns(name: string): boolean;
}

/** An allow-list pattern must match the whole name: `^` first, `$` last. Anything else would be a prefix match. */
export function assertAnchored(patterns: RegExp[]): void {
	for (const pattern of patterns)
		if (!pattern.source.startsWith("^") || !pattern.source.endsWith("$"))
			throw new Error(`unit name pattern is not anchored: ${pattern.source}`);
}

export function createUnitStore(opts: UnitStoreOptions): UnitStore {
	assertAnchored(opts.allow);
	const run = opts.run ?? runChild;
	const systemctlBin = opts.systemctl ?? FIXED.systemctl;
	const timeoutMs = opts.timeoutMs ?? LIMITS.systemctlTimeoutMs;

	const owns = (name: string): boolean =>
		name.length <= MAX_NAME_CHARS && opts.allow.some((p) => p.test(name));
	const checked = (name: string): string => {
		if (!owns(name))
			throw new NeoError("INVALID", "That unit is not managed by this module");
		return name;
	};
	const pathOf = (name: string) => join(opts.dir, checked(name));
	/** Where a unit is read from: the persistent folder when there is one. */
	const readPathOf = (name: string) =>
		join(opts.persistDir ?? opts.dir, checked(name));

	const systemctl = async (args: string[]) =>
		run({
			file: systemctlBin,
			args: ["--no-pager", "--no-ask-password", ...args],
			timeoutMs,
			maxOutputBytes: 64 * 1024,
			label: "systemctl",
		});
	const mustSucceed = async (args: string[], message: string) => {
		const out = await systemctl(args);
		if (out.code !== 0) throw new NeoError("UNAVAILABLE", message);
		return out;
	};

	/** The content of the file when it is a regular file we wrote; null when absent; CONFLICT when it is anything else. */
	async function readIfOurs(name: string): Promise<string | null> {
		const path = readPathOf(name);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw new NeoError("UNAVAILABLE", "The unit directory cannot be read");
		}
		if (!info.isFile())
			throw new NeoError("CONFLICT", "That unit was not written by neod");
		let handle: FileHandle | undefined;
		try {
			handle = await open(
				path,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			const buffer = Buffer.alloc(MAX_UNIT_BYTES + 1);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			const text = buffer.subarray(0, bytesRead).toString("utf8");
			if (!text.startsWith(`${UNIT_MARKER}\n`))
				throw new NeoError("CONFLICT", "That unit was not written by neod");
			return text;
		} catch (error) {
			if (error instanceof NeoError) throw error;
			throw new NeoError("CONFLICT", "That unit was not written by neod");
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	/** The folder of a drop-in; a link or a file in its place is not ours to write into. */
	async function makeDropInFolder(path: string): Promise<void> {
		await mkdir(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
		if (!(await lstat(path)).isDirectory())
			throw new NeoError("CONFLICT", "That unit was not written by neod");
		// The helper runs with UMask=0077; systemd's folders are world-readable.
		await chmod(path, 0o755);
	}

	/** Writes `<dir>/<name>` whole or not at all (a temporary file next to it, then a rename). */
	async function writeFileAtomic(
		dir: string,
		name: string,
		content: string,
	): Promise<void> {
		// A drop-in is `<unit>.d/<file>`: the temporary file goes into the same folder, which is made when it is not there.
		const target = join(dir, checked(name));
		const temp = join(
			dirname(target),
			`.${basename(target)}.${randomBytes(6).toString("hex")}.tmp`,
		);
		let handle: FileHandle | undefined;
		try {
			if (name.includes("/")) await makeDropInFolder(dirname(target));
			handle = await open(
				temp,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
				0o644,
			);
			await handle.writeFile(content, "utf8");
			// The helper runs with UMask=0077; the unit is world-readable like every unit.
			await handle.chmod(0o644);
			await handle.sync();
			await handle.close();
			handle = undefined;
			await rename(temp, target);
		} catch (error) {
			await handle?.close().catch(() => {});
			await unlink(temp).catch(() => {});
			if (error instanceof NeoError) throw error;
			throw new NeoError("UNAVAILABLE", "The unit could not be written");
		}
	}

	return {
		owns,

		async writeOwnedUnit(name, content) {
			checked(name);
			if (
				!content.startsWith(`${UNIT_MARKER}\n`) ||
				content.includes("\0") ||
				Buffer.byteLength(content) > MAX_UNIT_BYTES
			)
				throw new NeoError("INVALID", "A unit must carry the neod marker");
			// A unit that exists and is not ours stops here.
			await readIfOurs(name);
			// The persistent copy first: a unit that systemd knows but the volume does not would be gone after the next unlock.
			if (opts.persistDir)
				await writeFileAtomic(opts.persistDir, name, content);
			await writeFileAtomic(opts.dir, name, content);
			await mustSucceed(["daemon-reload"], "systemd did not reload");
		},

		async removeOwnedUnit(name) {
			const path = readPathOf(name);
			if ((await readIfOurs(name)) === null) return false;
			try {
				await unlink(path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
				throw new NeoError("UNAVAILABLE", "The unit could not be removed");
			}
			// The copy systemd loads goes too (after a reboot it is copied back from the volume, so it may be gone already).
			if (opts.persistDir) await unlink(pathOf(name)).catch(() => {});
			// An empty drop-in folder goes with its file; one that holds anything else stays.
			if (name.includes("/")) await rmdir(dirname(path)).catch(() => {});
			await mustSucceed(["daemon-reload"], "systemd did not reload");
			return true;
		},

		async readOwnedUnit(name) {
			return readIfOurs(name);
		},

		async listUnits() {
			const names = await readdir(opts.persistDir ?? opts.dir).catch(
				() => [] as string[],
			);
			return names.filter(owns).sort();
		},

		async enableNow(name) {
			// With a persistent folder nothing is enabled (no link with the share's name on the root): the unit is started now,
			// and the unlock starts it again after a reboot (binds.sh up).
			await mustSucceed(
				opts.persistDir
					? ["start", "--", checked(name)]
					: ["enable", "--now", "--quiet", "--", checked(name)],
				"The unit could not be enabled",
			);
		},

		async disableNow(name) {
			await mustSucceed(
				opts.persistDir
					? ["stop", "--", checked(name)]
					: ["disable", "--now", "--quiet", "--", checked(name)],
				"The unit could not be disabled",
			);
		},

		async setEnabled(name, on) {
			// see `enableNow`
			if (opts.persistDir) return;
			await mustSucceed(
				[on ? "enable" : "disable", "--quiet", "--", checked(name)],
				`The unit could not be ${on ? "enabled" : "disabled"}`,
			);
		},

		async start(name) {
			await mustSucceed(
				["start", "--", checked(name)],
				"The unit did not start",
			);
		},

		async stop(names) {
			await mustSucceed(
				["stop", "--", ...names.map(checked)],
				"The unit did not stop",
			);
		},

		async daemonReload() {
			await mustSucceed(["daemon-reload"], "systemd did not reload");
		},

		async show(name, properties) {
			const out = await mustSucceed(
				[
					"show",
					"--timestamp=unix",
					...properties.flatMap((p) => ["-p", p]),
					"--",
					checked(name),
				],
				"systemd did not answer",
			);
			const map: Record<string, string> = {};
			for (const line of out.stdout.split("\n")) {
				const at = line.indexOf("=");
				if (at > 0) map[line.slice(0, at)] = line.slice(at + 1);
			}
			return map;
		},
	};
}

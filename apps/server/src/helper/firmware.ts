import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import {
	FIRMWARE_CHANGED,
	FIRMWARE_MAX_BYTES,
	type FirmwareFile,
	FirmwareFileName,
	type FirmwareFingerprint,
	type FirmwareReadResult,
	NeoError,
} from "@neo/shared";
import { type KeptKind, keepAside } from "./firmware-aside.js";
import { FIXED } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import { openConfined, procResolveFd, type ResolveFd } from "./paths.js";

// The UEFI and TPM state of a machine (D9). Read: the NVRAM file and the regular files of the swtpm directory, copied
// out so a backup can hold them. Write (restore): libvirt has no API to set either, so the helper writes them, and only
// these two places: `<nvramDir>/<name>_VARS.qcow2` and the regular files of `<swtpmDir>/<uuid>/tpm2/`. A write is three
// steps: `stage` puts the new files beside the old ones as `<file>.neo-new`, `commit` swaps them in (the old ones go to
// `.neo-prev`, removed at the end unless the caller keeps them), `revert` undoes a stage or a commit. Nothing
// is written while the domain runs. No path comes from the caller: names are checked, directories are fixed.
//
// Nothing of a machine is destroyed here: before a step removes or replaces a file it is kept aside in neod's own folder
// (`firmware-aside.ts`), and a step that cannot keep it stops before anything is lost. `keep` does the same for a machine that
// libvirt is about to delete with its files (`undefine --nvram --tpm`), except when the owner orders that deletion.
//
// Confinement (I-1): the swtpm directory of a machine belongs to the swtpm user, and the NVRAM folder's parent to the
// libvirt user, so either may swap a folder for a symlink while the helper (root) works. The helper therefore opens
// every folder once (O_DIRECTORY | O_NOFOLLOW, one component at a time, starting at a root-owned folder) and does all
// file operations through `/proc/self/fd/<n>/<name>`: the kernel resolves the descriptor, not the path, so a later swap
// of the folder's name changes nothing. A name is one plain component and the last component is never followed.
//
// Who owns which file (fix round 3): `.neo-new` is the staged copy of a backup or a move (anyone may remove it, it is kept
// aside); `.neo-prev`/`.neo-none` is the kept state of a restore that is not settled, and only `revert` (puts it back) and
// `settle` (removes it) touch it, and a `commit` that finishes its own cut-off run; `stage` refuses while it is there. The NVRAM folder holds every machine's file, so what the helper
// leaves there carries the machine's UUID as well (`<name>_VARS.qcow2.neo-prev-<uuid>`): a later machine of the same name
// never sees, blocks on or deletes the files of an earlier one. Every write step runs alone (one at a time in this process),
// so two callers can never interleave their renames. `commit` and `revert` replace live files only when they hold what the
// caller says (`expect`): state a guest has written since is never replaced.
//
// A step cut off between two file operations (the helper restarted, the box lost power: fix round 4) is finished by running it
// again; nothing has to be cleaned up first. Each file of a commit goes from {live, new} to {prev or none, new} to {prev or none,
// live}: the old file (or a `.neo-none` marker when there was none) is set aside before the new one moves in, so a commit that
// runs again sees per file what is done. A revert first removes the staged files, then moves each kept file back with one rename
// (which replaces the live file at once): a live file is never removed before its replacement is in place. Settle and discard only
// remove.

export const NEW_SUFFIX = ".neo-new";
export const PREV_SUFFIX = ".neo-prev";
/** An empty marker beside a file that a kept commit created (there was nothing before it): a revert removes the file. */
export const NONE_SUFFIX = ".neo-none";
const NVRAM_SUFFIX = "_VARS.qcow2";

/** Whether an entry of `skipped` names the staged UEFI variables of this machine (`<name>_VARS.qcow2.neo-new-<uuid>`). */
export const isStagedNvram = (entry: string, uuid: string): boolean =>
	entry.endsWith(`${NVRAM_SUFFIX}${NEW_SUFFIX}-${uuid}`);

export interface FirmwareDeps {
	nvramDir: string;
	swtpmDir: string;
	/** neod's folder for what a step removes or replaces (root only). */
	keptDir: string;
	now: () => number;
	qemuRunDir: string;
	swtpmRunDir: string;
	/** libvirt's qemu.conf: where `swtpm_user` and `swtpm_group` are read from. */
	qemuConf: string;
	passwd: string;
	group: string;
	/** Gives an open file or folder to a user (never by path: the descriptor is the thing that was checked). */
	fchown: (handle: FileHandle, uid: number, gid: number) => Promise<void>;
	resolveFd: ResolveFd;
	/**
	 * The path through which an open folder is used: `/proc/self/fd/<n>` on Linux. `opened` is the path it was opened
	 * with (tests on another system have no /proc and use it as is, which gives up the protection against a swap).
	 */
	dirPath: (handle: FileHandle, opened: string) => string;
	/** The owner the swtpm root folder must have (root; a test runs as itself). */
	rootUid: number;
	/**
	 * A test seam: called after the folders are open (where a folder could be swapped) and before every file operation that changes
	 * something (create, rename, unlink: where a helper that dies leaves a step half done).
	 */
	hook?: (point: "opened" | "file") => Promise<void> | void;
	maxBytes: number;
	/** The helper's journal. Never gets a file's content. */
	log?: (line: string) => void;
}

export const defaultFirmwareDeps = (): FirmwareDeps => ({
	log: (line) => console.error(line),
	nvramDir: FIXED.nvramDir,
	swtpmDir: FIXED.swtpmDir,
	keptDir: FIXED.keptFirmwareDir,
	now: () => Date.now(),
	qemuRunDir: FIXED.qemuRunDir,
	swtpmRunDir: FIXED.swtpmRunDir,
	qemuConf: FIXED.qemuConf,
	passwd: FIXED.passwd,
	group: FIXED.group,
	fchown: (handle, uid, gid) => handle.chown(uid, gid),
	resolveFd: procResolveFd,
	dirPath: (handle) => `/proc/self/fd/${handle.fd}`,
	rootUid: 0,
	maxBytes: FIRMWARE_MAX_BYTES,
});

type FirmwareOp = "vm.firmware.read" | "vm.firmware.write";

const code = (error: unknown): string | undefined =>
	(error as NodeJS.ErrnoException).code;

const exists = async (path: string): Promise<boolean> =>
	lstat(path).then(
		() => true,
		() => false,
	);

/** A domain name as one file name component (the schema already refuses `/` and control characters). */
function plain(name: string): string {
	if (
		name === "" ||
		name === "." ||
		name === ".." ||
		name.includes("/") ||
		name.includes("\0")
	)
		throw new NeoError("INVALID", "Not a plain machine name");
	return name;
}

/** `key = "value"` of qemu.conf, last one wins (libvirt reads it the same way); null when the key is not set. */
export function confValue(text: string, key: string): string | null {
	let found: string | null = null;
	for (const line of text.split("\n")) {
		const match = new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\s#]+)"`).exec(line);
		if (match?.[1]) found = match[1];
	}
	return found;
}

/** The id of a name in a passwd or group file (`name:x:id:...`), null when the name is not there. */
export function idOf(text: string, name: string): number | null {
	for (const line of text.split("\n")) {
		const parts = line.split(":");
		if (parts[0] === name) {
			const id = Number(parts[2]);
			return Number.isInteger(id) && id >= 0 ? id : null;
		}
	}
	return null;
}

/** A folder opened once and used through its descriptor from then on. */
interface Dir {
	handle: FileHandle;
	/** `/proc/self/fd/<n>` (or the opened path in a test): every file of the folder is `at(name)`. */
	path: string;
	dev: number;
	uid: number;
	mode: number;
	/** One plain component below the folder. */
	at(name: string): string;
}

const DIR_FLAGS =
	constants.O_RDONLY |
	constants.O_DIRECTORY |
	constants.O_NOFOLLOW |
	constants.O_NONBLOCK |
	constants.O_NOCTTY;

const MOVED = "The TPM state is not where it is expected";

export function createFirmwareModule(
	deps: FirmwareDeps,
): OpsModule & { ops: Pick<Handlers, FirmwareOp> } {
	const nvramName = (name: string) => `${plain(name)}${NVRAM_SUFFIX}`;

	/** Opens a folder without following a symlink; null when it is not there. */
	async function openDir(path: string): Promise<Dir | null> {
		let handle: FileHandle;
		try {
			handle = await open(path, DIR_FLAGS);
		} catch (error) {
			if (code(error) === "ENOENT") return null;
			// ELOOP (a symlink), ENOTDIR (something else): the folder is not what it should be.
			throw new NeoError("INVALID", MOVED);
		}
		try {
			const info = await handle.stat();
			if (!info.isDirectory()) throw new NeoError("INVALID", MOVED);
			const dirPath = deps.dirPath(handle, path);
			return {
				handle,
				path: dirPath,
				dev: info.dev,
				uid: info.uid,
				mode: info.mode,
				at: (name) => join(dirPath, plain(name)),
			};
		} catch (error) {
			await handle.close().catch(() => {});
			throw error;
		}
	}

	const closeDir = (dir: Dir | null) => dir?.handle.close().catch(() => {});

	/**
	 * The `tpm2` folder of a machine, reached from the root-owned swtpm folder one opened folder at a time. Each level
	 * is opened below the descriptor of the one before it, so nothing that a swtpm user could rename or replace after
	 * the open can lead the helper anywhere else.
	 */
	async function openTpmDir(
		uuid: string,
		create: boolean,
		owner?: Owner,
	): Promise<Dir | null> {
		const root = await openDir(deps.swtpmDir);
		if (root === null) {
			if (!create) return null;
			throw new NeoError("UNAVAILABLE", "libvirt has no swtpm directory");
		}
		const opened: Dir[] = [root];
		try {
			// Whoever else can write the root can swap a machine's folder; libvirt makes it root's with mode 0711.
			if (root.uid !== deps.rootUid || (root.mode & 0o022) !== 0)
				throw new NeoError("INVALID", MOVED);
			let parent = root;
			for (const name of [plain(uuid), "tpm2"]) {
				const path = join(parent.path, name);
				let dir = await openDir(path);
				if (dir === null) {
					if (!create) return null;
					await mkdir(path, { mode: 0o700 });
					dir = await openDir(path);
					if (dir === null) throw new NeoError("INVALID", MOVED);
					opened.push(dir);
					if (owner) await deps.fchown(dir.handle, owner.uid, owner.gid);
				} else {
					opened.push(dir);
				}
				if (dir.dev !== root.dev) throw new NeoError("INVALID", MOVED);
				parent = dir;
			}
			const tpm = opened.pop() as Dir;
			return tpm;
		} finally {
			for (const dir of opened) await closeDir(dir);
		}
	}

	interface Owner {
		uid: number;
		gid: number;
	}

	/** libvirt's swtpm user and group: `swtpm_user` / `swtpm_group` of qemu.conf, else `tss`. */
	async function swtpmOwner(): Promise<Owner> {
		const conf = await readFile(deps.qemuConf, "utf8").catch(() => "");
		const user = confValue(conf, "swtpm_user") ?? "tss";
		const group = confValue(conf, "swtpm_group") ?? user;
		const passwd = await readFile(deps.passwd, "utf8").catch(() => "");
		const groups = await readFile(deps.group, "utf8").catch(() => "");
		const uid = idOf(passwd, user);
		const gid = idOf(groups, group);
		if (uid === null || gid === null)
			throw new NeoError("UNAVAILABLE", `The TPM user ${user} does not exist`);
		return { uid, gid };
	}

	async function readAll(handle: FileHandle, size: number): Promise<Buffer> {
		const buffer = Buffer.alloc(size);
		let read = 0;
		while (read < size) {
			const { bytesRead } = await handle.read(buffer, read, size - read, read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		return buffer.subarray(0, read);
	}

	// ---- read ----

	async function read(args: {
		name: string;
		uuid: string;
	}): Promise<FirmwareReadResult> {
		let total = 0;
		const budget = (size: number) => {
			total += size;
			if (total > deps.maxBytes)
				throw new NeoError("INVALID", "The UEFI and TPM state is too large");
		};
		let nvram: string | null = null;
		try {
			const { handle, size } = await openConfined(
				deps.nvramDir,
				plain(args.name),
				NVRAM_SUFFIX,
				deps.resolveFd,
			);
			try {
				budget(size);
				nvram = (await readAll(handle, size)).toString("base64");
			} finally {
				await handle.close().catch(() => {});
			}
		} catch (error) {
			// A machine without a NVRAM file is a BIOS machine; a symlink or a special file is a refusal, not an absence.
			if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
				throw error;
		}

		const skipped: string[] = [];
		// Staged UEFI variables are named too, and first (the list is cut at 64): a move asks whether the only copy waits here. The end of
		// the name is kept, it carries what it is.
		const vars = await openDir(deps.nvramDir);
		if (vars !== null)
			try {
				for (const entry of await nvramSides(vars, args.uuid, [NEW_SUFFIX]))
					skipped.push(entry.slice(-120));
			} finally {
				await closeDir(vars);
			}
		let tpm: FirmwareFile[] | null = null;
		const dir = await openTpmDir(args.uuid, false);
		if (dir !== null) {
			try {
				tpm = [];
				// The files are opened by the real path of the folder and checked after the open (openConfined).
				const real = await realpath(dir.path);
				const names = (await readdir(dir.path)).sort();
				for (const name of names) {
					if (
						tpm.length >= 32 ||
						!FirmwareFileName.safeParse(name).success ||
						name.endsWith(NEW_SUFFIX) ||
						name.endsWith(PREV_SUFFIX) ||
						name.endsWith(NONE_SUFFIX)
					) {
						skipped.push(name.slice(0, 120));
						continue;
					}
					const info = await lstat(dir.at(name));
					if (!info.isFile() || info.nlink > 1) {
						skipped.push(name);
						continue;
					}
					budget(info.size);
					const { handle, size } = await openConfined(
						real,
						name,
						"",
						deps.resolveFd,
					);
					try {
						tpm.push({
							name,
							data: (await readAll(handle, size)).toString("base64"),
						});
					} finally {
						await handle.close().catch(() => {});
					}
				}
			} finally {
				await closeDir(dir);
			}
		}
		return { nvram, tpm, skipped: skipped.slice(0, 64) };
	}

	// ---- write ----

	/**
	 * The machine must not run: no status file of the domain by its name or carrying its UUID, no swtpm pid or socket
	 * file naming it.
	 */
	async function assertStopped(name: string, uuid: string): Promise<void> {
		if (await exists(join(deps.qemuRunDir, `${plain(name)}.xml`)))
			throw new NeoError("CONFLICT", `${name} is running`);
		for (const entry of await readdir(deps.qemuRunDir).catch(() => [])) {
			if (!entry.endsWith(".xml")) continue;
			const text = await readFile(join(deps.qemuRunDir, entry), "utf8").catch(
				() => "",
			);
			if (text.includes(`<uuid>${uuid}</uuid>`))
				throw new NeoError("CONFLICT", `${name} is running`);
		}
		// libvirt names them `<domain id>-<name>-swtpm.<pid|sock>`: the name is matched whole (`-web-swtpm` is in `3-x-web-swtpm.pid`, m-E)
		const entries = await readdir(deps.swtpmRunDir).catch(() => []);
		if (
			entries.some((entry) => /^\d+-(.+)-swtpm\.\w+$/.exec(entry)?.[1] === name)
		)
			throw new NeoError("CONFLICT", `${name}'s TPM is running`);
	}

	/** Deletes a file; one that is not there is fine. */
	async function remove(path: string): Promise<void> {
		await deps.hook?.("file");
		await unlink(path).catch((error) => {
			if (code(error) !== "ENOENT") throw error;
		});
	}

	/** One rename (it replaces `to` at once when that is there). */
	async function move(from: string, to: string): Promise<void> {
		await deps.hook?.("file");
		await rename(from, to);
	}

	function decode(file: { data: string }): Buffer {
		return Buffer.from(file.data, "base64");
	}

	/** Writes `<dir>/<name>` exclusively (a leftover of an earlier stage is removed first), 0600, with the owner given. */
	async function writeNew(
		dir: Dir,
		name: string,
		bytes: Buffer,
		owner: Owner | null,
	): Promise<void> {
		const path = dir.at(name);
		await remove(path);
		await deps.hook?.("file");
		const handle = await open(
			path,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o600,
		);
		try {
			await handle.writeFile(bytes);
			if (owner) await deps.fchown(handle, owner.uid, owner.gid);
			await handle.sync();
		} finally {
			await handle.close().catch(() => {});
		}
	}

	/** What the helper adds to the name of a file of its own in the NVRAM folder: the machine's UUID (see the header). */
	const tagOf = (uuid: string) => `-${plain(uuid)}`;

	/** Entries of the NVRAM folder that the helper made for this machine (by UUID, whatever its name was) with one of `suffixes`. */
	async function nvramSides(
		dir: Dir,
		uuid: string,
		suffixes: string[],
	): Promise<string[]> {
		const out: string[] = [];
		for (const entry of await readdir(dir.path))
			for (const suffix of suffixes) {
				const end = `${suffix}${tagOf(uuid)}`;
				if (
					entry.endsWith(end) &&
					entry.slice(0, -end.length).endsWith(NVRAM_SUFFIX)
				)
					out.push(entry);
			}
		return out;
	}

	/** SHA-256 of a regular file of a folder (never through a symlink); a thing that is not one gets a value no hash has. */
	async function hashOf(dir: Dir, name: string): Promise<string> {
		let handle: FileHandle;
		try {
			handle = await open(
				dir.at(name),
				constants.O_RDONLY |
					constants.O_NOFOLLOW |
					constants.O_NONBLOCK |
					constants.O_NOCTTY,
			);
		} catch {
			return "not a regular file";
		}
		try {
			const info = await handle.stat();
			if (!info.isFile()) return "not a regular file";
			if (info.size > deps.maxBytes) return "too large";
			return createHash("sha256")
				.update(await readAll(handle, info.size))
				.digest("hex");
		} finally {
			await handle.close().catch(() => {});
		}
	}

	/**
	 * One firmware file of a machine and what is beside it: the live file, its staged copy (`.neo-new`), and its kept old state
	 * (`.neo-prev`) or the marker that there was none (`.neo-none`). `key` is its name in a fingerprint.
	 */
	interface Slot {
		dir: Dir;
		name: string;
		/** What the NVRAM folder adds to the helper's own files (the UUID); "" in the TPM folder. */
		tag: string;
		key: string;
		/** Something is there under the live name. */
		live: boolean;
		/** ... and `vm.firmware.read` takes it (in the TPM folder: a regular file with one link), so it is in a fingerprint. */
		seen: boolean;
		/** A TPM file with more than one link: never moved (another name would still reach it). */
		odd: boolean;
		staged: boolean;
		prev: boolean;
		none: boolean;
	}

	const sideName = (slot: Slot, suffix: string) =>
		`${slot.name}${suffix}${slot.tag}`;
	const side = (slot: Slot, suffix: string) =>
		slot.dir.at(sideName(slot, suffix));

	/** The NVRAM file of the machine and every TPM file name that is there live, staged or kept. */
	async function slotsOf(
		name: string,
		uuid: string,
		dirs: { nvram: Dir | null; tpm: Dir | null },
	): Promise<Slot[]> {
		const out: Slot[] = [];
		const fill = async (dir: Dir, file: string, tag: string, key: string) => {
			const info = await lstat(dir.at(file)).catch(() => null);
			const tpm = key !== "nvram";
			const slot: Slot = {
				dir,
				name: file,
				tag,
				key,
				live: info !== null,
				seen: info !== null && (!tpm || (info.isFile() && info.nlink <= 1)),
				odd: tpm && info?.isFile() === true && info.nlink > 1,
				staged: false,
				prev: false,
				none: false,
			};
			slot.staged = await exists(side(slot, NEW_SUFFIX));
			slot.prev = await exists(side(slot, PREV_SUFFIX));
			slot.none = await exists(side(slot, NONE_SUFFIX));
			out.push(slot);
		};
		if (dirs.nvram)
			await fill(dirs.nvram, nvramName(name), tagOf(uuid), "nvram");
		if (dirs.tpm) {
			const names = new Set<string>();
			for (const entry of await readdir(dirs.tpm.path)) {
				const suffix = [NEW_SUFFIX, PREV_SUFFIX, NONE_SUFFIX].find((s) =>
					entry.endsWith(s),
				);
				const base = suffix ? entry.slice(0, -suffix.length) : entry;
				if (FirmwareFileName.safeParse(base).success) names.add(base);
			}
			for (const file of [...names].sort())
				await fill(dirs.tpm, file, "", `tpm/${file}`);
		}
		return out;
	}

	// ---- what is about to go ----

	/** A file a step is going to remove or replace, and the name it is kept under (its name in libvirt's folder). */
	interface Doomed {
		kind: KeptKind;
		dir: Dir;
		entry: string;
		name: string;
	}

	const doomedOf = (slot: Slot, entry: string): Doomed => ({
		kind: slot.key === "nvram" ? "nvram" : "tpm",
		dir: slot.dir,
		entry,
		name: slot.name,
	});

	/** The helper's own files of one suffix for this machine: in the NVRAM folder by UUID, in the TPM folder all of them. */
	async function sidesOf(
		uuid: string,
		dirs: { nvram: Dir | null; tpm: Dir | null },
		suffix: string,
	): Promise<Doomed[]> {
		const out: Doomed[] = [];
		if (dirs.nvram) {
			const end = `${suffix}${tagOf(uuid)}`;
			for (const entry of await nvramSides(dirs.nvram, uuid, [suffix]))
				out.push({
					kind: "nvram",
					dir: dirs.nvram,
					entry,
					name: entry.slice(0, -end.length),
				});
		}
		if (dirs.tpm)
			for (const entry of await readdir(dirs.tpm.path)) {
				if (!entry.endsWith(suffix)) continue;
				const name = entry.slice(0, -suffix.length);
				if (FirmwareFileName.safeParse(name).success)
					out.push({ kind: "tpm", dir: dirs.tpm, entry, name });
			}
		return out;
	}

	/** Keeps a copy of these files, one set per kind. The folder of the machine's sets when something was kept, else null. */
	async function aside(
		uuid: string,
		doomed: readonly Doomed[],
	): Promise<string | null> {
		let kept: string | null = null;
		for (const kind of ["tpm", "nvram"] as const) {
			const sources = doomed
				.filter((d) => d.kind === kind)
				.map((d) => ({ path: d.dir.at(d.entry), name: d.name }));
			if (sources.length > 0)
				kept = (await keepAside(deps, uuid, kind, sources)) ?? kept;
		}
		if (kept)
			deps.log?.(
				`neo-helper: older UEFI or TPM files of machine ${uuid} were not deleted, they are kept in ${kept}`,
			);
		return kept;
	}

	const changed = (name: string) =>
		new NeoError(
			"CONFLICT",
			`The UEFI and TPM state of ${name} ${FIRMWARE_CHANGED}; nothing was changed`,
		);

	/** The two folders of a machine, opened for one operation and closed after it. */
	async function withDirs<T>(
		uuid: string,
		create: { nvram: boolean; tpm: boolean },
		owner: Owner | undefined,
		run: (dirs: { nvram: Dir | null; tpm: Dir | null }) => Promise<T>,
	): Promise<T> {
		let nvram: Dir | null = null;
		let tpm: Dir | null = null;
		try {
			nvram = await openDir(deps.nvramDir);
			if (nvram === null && create.nvram)
				throw new NeoError("UNAVAILABLE", "libvirt has no NVRAM directory");
			tpm = await openTpmDir(uuid, create.tpm, owner);
			await deps.hook?.("opened");
			return await run({ nvram, tpm });
		} finally {
			await closeDir(nvram);
			await closeDir(tpm);
		}
	}

	async function stage(args: {
		name: string;
		uuid: string;
		nvram?: string;
		tpm?: FirmwareFile[];
	}): Promise<string | null> {
		await assertStopped(args.name, args.uuid);
		const nvramBytes =
			args.nvram === undefined ? null : decode({ data: args.nvram });
		const tpmFiles = (args.tpm ?? []).map((f) => ({
			name: f.name,
			bytes: decode(f),
		}));
		const names = tpmFiles.map((f) => f.name);
		if (new Set(names).size !== names.length)
			throw new NeoError("INVALID", "Two TPM files with one name");
		// The staging suffixes belong to the helper: a file that carries one would be taken for a leftover.
		if (
			names.some(
				(n) =>
					n.endsWith(NEW_SUFFIX) ||
					n.endsWith(PREV_SUFFIX) ||
					n.endsWith(NONE_SUFFIX),
			)
		)
			throw new NeoError("INVALID", "A TPM file name ends like a staging file");
		const total =
			(nvramBytes?.length ?? 0) +
			tpmFiles.reduce((sum, f) => sum + f.bytes.length, 0);
		if (total > deps.maxBytes)
			throw new NeoError("INVALID", "The UEFI and TPM state is too large");
		if (nvramBytes === null && tpmFiles.length === 0)
			throw new NeoError("INVALID", "Nothing to stage");
		// The kept state of an earlier restore (`.neo-prev`, `.neo-none`) is never replayed here: the machine has run on since, and a
		// revert would put a month-old TPM state back. It is that restore's to settle or revert; this stage waits for it.
		await assertNoKept(args);
		// What an abandoned stage or an ended move left (`.neo-new`) goes first, so commit never mixes two. It may be the only copy
		// of a TPM file: it is kept aside.
		const kept = await discardStaged(args, { aside: true });

		try {
			const owner = tpmFiles.length > 0 ? await swtpmOwner() : undefined;
			await withDirs(
				args.uuid,
				{ nvram: nvramBytes !== null, tpm: tpmFiles.length > 0 },
				owner,
				async ({ nvram, tpm }) => {
					if (nvramBytes !== null) {
						const dir = nvram as Dir;
						const file = nvramName(args.name);
						const current = await lstat(dir.at(file)).catch(() => null);
						// A file that is there keeps its owner (libvirt relabels the file when the machine starts anyway).
						await writeNew(
							dir,
							`${file}${NEW_SUFFIX}${tagOf(args.uuid)}`,
							nvramBytes,
							current?.isFile() ? { uid: current.uid, gid: current.gid } : null,
						);
					}
					if (tpmFiles.length > 0) {
						const dir = tpm as Dir;
						for (const file of tpmFiles)
							await writeNew(
								dir,
								`${file.name}${NEW_SUFFIX}`,
								file.bytes,
								owner as Owner,
							);
					}
				},
			);
		} catch (error) {
			// A stage that fails half way leaves nothing behind (the caller only discards a stage that returned). What goes here is
			// what this call wrote, and the caller still has it.
			await discardStaged(args, { aside: false }).catch(() => {});
			throw error;
		}
		return kept;
	}

	/** The kept files (`.neo-prev`, `.neo-none`) of this machine, as paths: its own in the TPM folder, by UUID in the NVRAM folder. */
	async function keptFiles(
		uuid: string,
		dirs: { nvram: Dir | null; tpm: Dir | null },
	): Promise<{ dir: Dir; entry: string }[]> {
		const out: { dir: Dir; entry: string }[] = [];
		if (dirs.nvram)
			for (const entry of await nvramSides(dirs.nvram, uuid, [
				PREV_SUFFIX,
				NONE_SUFFIX,
			]))
				out.push({ dir: dirs.nvram, entry });
		if (dirs.tpm)
			for (const entry of await readdir(dirs.tpm.path)) {
				const base = entry.endsWith(PREV_SUFFIX)
					? entry.slice(0, -PREV_SUFFIX.length)
					: entry.endsWith(NONE_SUFFIX)
						? entry.slice(0, -NONE_SUFFIX.length)
						: null;
				if (base !== null && FirmwareFileName.safeParse(base).success)
					out.push({ dir: dirs.tpm, entry });
			}
		return out;
	}

	/** Refuses while kept copies of a restore that is not settled are there (the machine's own files only). */
	async function assertNoKept(args: {
		name: string;
		uuid: string;
	}): Promise<void> {
		const found = await withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async (dirs) => (await keptFiles(args.uuid, dirs)).length > 0,
		);
		if (found)
			throw new NeoError(
				"CONFLICT",
				`An earlier restore of ${args.name} has not finished with its UEFI and TPM state yet; neo says on Home what it waits for`,
			);
	}

	/** Removes the staged files (`.neo-new`) of this machine and nothing else. A running machine does not use them. */
	async function discardStaged(
		args: { name: string; uuid: string },
		opts: { aside: boolean },
	): Promise<string | null> {
		return withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async (dirs) => {
				const staged = await sidesOf(args.uuid, dirs, NEW_SUFFIX);
				const kept = opts.aside ? await aside(args.uuid, staged) : null;
				for (const file of staged) await remove(file.dir.at(file.entry));
				return kept;
			},
		);
	}

	async function commit(args: {
		name: string;
		uuid: string;
		keep?: boolean;
		expect?: FirmwareFingerprint;
	}): Promise<string | null> {
		return withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async (dirs) => {
				const slots = await slotsOf(args.name, args.uuid, dirs);
				// first: a commit that was done already (its answer lost) is told so, also while the machine runs (m-3)
				if (!slots.some((s) => s.staged))
					throw new NeoError("NOT_FOUND", "Nothing is staged");
				await assertStopped(args.name, args.uuid);
				// Staged and kept files together are one commit that was cut off (`stage` refuses while kept files are there): it is
				// finished from where it stopped. A file that was set aside and has a live file again was written since (a machine
				// started in between gets a fresh NVRAM): it is not replaced.
				if (slots.some((s) => s.staged && s.live && (s.prev || s.none)))
					throw changed(args.name);
				if (args.expect) {
					// the state before this commit: a set-aside file holds it, a marker says there was none, else the live file has it
					const old: Record<string, string> = {};
					for (const s of slots)
						if (s.prev)
							old[s.key] = await hashOf(s.dir, sideName(s, PREV_SUFFIX));
						else if (!s.none && s.seen)
							old[s.key] = await hashOf(s.dir, s.name);
					const want = args.expect;
					for (const key of new Set([
						...Object.keys(old),
						...Object.keys(want),
					]))
						if (old[key] !== want[key]) throw changed(args.name);
				}
				const tpmStaged = slots.some((s) => s.key !== "nvram" && s.staged);
				const odd = tpmStaged && slots.find((s) => s.odd);
				if (odd)
					throw new NeoError("INVALID", `${odd.name} has more than one link`);
				// without `keep` what is replaced goes at the end: it is kept aside before anything moves
				const replaced = args.keep
					? null
					: await aside(
							args.uuid,
							slots
								.filter(
									(s) =>
										s.live &&
										!s.prev &&
										!s.none &&
										(s.staged || (tpmStaged && s.key !== "nvram" && s.seen)),
								)
								.map((s) => doomedOf(s, s.name)),
						);
				// 1. TPM files the new set does not have are set aside first (a stale volatile state would not fit the new files); a
				// commit that runs again finds them done
				if (tpmStaged)
					for (const s of slots)
						if (s.key !== "nvram" && !s.staged && s.seen && !s.prev && !s.none)
							await move(s.dir.at(s.name), side(s, PREV_SUFFIX));
				// 2. each staged file: the old one aside (or the marker that there was none) BEFORE the new one moves in
				for (const s of slots) {
					if (!s.staged) continue;
					if (!s.prev && !s.none) {
						if (s.live) await move(s.dir.at(s.name), side(s, PREV_SUFFIX));
						else
							await writeNew(
								s.dir,
								sideName(s, NONE_SUFFIX),
								Buffer.alloc(0),
								null,
							);
					}
					await move(side(s, NEW_SUFFIX), s.dir.at(s.name));
				}
				// Without `keep` the old state goes now (one cut off here leaves it kept: `settle` removes it). With `keep` it stays,
				// so that `revert` can put it back until `settle` says the restore is final.
				if (args.keep) return null;
				return (await settleIn(args.uuid, dirs)) ?? replaced;
			},
		);
	}

	/**
	 * Deletes staged files and puts back the kept state of a commit, also of one that was cut off. With `expect`, only a live file
	 * that still holds what the commit wrote (or is not there) is replaced, and with `was` no other file may have been made or changed
	 * since: a machine that has run since keeps its state. A revert that was cut off is finished by running it again: a file it put
	 * back already has no kept copy any more and holds `was`.
	 */
	async function revert(args: {
		name: string;
		uuid: string;
		expect?: FirmwareFingerprint;
		was?: FirmwareFingerprint;
	}): Promise<string | null> {
		await assertStopped(args.name, args.uuid);
		return withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async (dirs) => {
				const slots = await slotsOf(args.name, args.uuid, dirs);
				const kept = slots.filter((s) => s.prev || s.none);
				const { expect: want, was } = args;
				// A file with a kept copy must hold what the commit wrote, or be gone (nothing to lose). With `was`, every other file
				// must hold what the commit wrote or what was there before it (put back by a revert that was cut off): a file a boot made
				// or changed is the guest's.
				if (want && kept.length > 0)
					for (const s of slots) {
						const isKept = s.prev || s.none;
						if (!isKept && !was) continue;
						const live = s.seen ? await hashOf(s.dir, s.name) : undefined;
						const fine = isKept
							? live === undefined || live === want[s.key]
							: live === want[s.key] || live === was?.[s.key];
						if (!fine) throw changed(args.name);
					}
				// what goes or is replaced below is kept aside before any of it is touched
				const staged = await aside(
					args.uuid,
					slots
						.filter((s) => s.staged)
						.map((s) => doomedOf(s, sideName(s, NEW_SUFFIX))),
				);
				const replaced = await aside(
					args.uuid,
					kept.filter((s) => s.live).map((s) => doomedOf(s, s.name)),
				);
				// 1. the staged files first: a revert cut off after this point has none left, so no commit ever takes it up
				for (const s of slots) if (s.staged) await remove(side(s, NEW_SUFFIX));
				// 2. each kept file back with one rename (it replaces the live file at once); a marker: the file the commit made goes
				for (const s of kept)
					if (s.prev) await move(side(s, PREV_SUFFIX), s.dir.at(s.name));
					else {
						await remove(s.dir.at(s.name));
						await remove(side(s, NONE_SUFFIX));
					}
				return replaced ?? staged;
			},
		);
	}

	/**
	 * The restore is final: the files a kept commit left (`.neo-prev`, `.neo-none`) are removed. Nothing to settle is fine. A running
	 * machine does not use them, so it does not wait for a stop (m-3); in the NVRAM folder only the files tagged with this UUID go.
	 */
	async function settle(args: {
		name: string;
		uuid: string;
	}): Promise<string | null> {
		return withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			(dirs) => settleIn(args.uuid, dirs),
		);
	}

	async function settleIn(
		uuid: string,
		dirs: { nvram: Dir | null; tpm: Dir | null },
	): Promise<string | null> {
		// (a `.neo-none` marker is empty: there is nothing in it to keep)
		const kept = await aside(uuid, await sidesOf(uuid, dirs, PREV_SUFFIX));
		for (const { dir, entry } of await keptFiles(uuid, dirs)) {
			const info = await lstat(dir.at(entry));
			if (info.isFile()) await remove(dir.at(entry));
		}
		return kept;
	}

	/**
	 * What is in the machine's folder of the TPM state that `keep` makes no copy of, while libvirt removes the whole folder with the
	 * machine: the state of a TPM 1.2 (`tpm1.2/`), a file of an unknown name. Empty files (swtpm's lock), links and sockets hold nothing.
	 */
	async function unknownTpm(uuid: string, tpm: Dir | null): Promise<string[]> {
		const out: string[] = [];
		const look = async (dir: Dir, known: (entry: string) => boolean) => {
			for (const entry of await readdir(dir.path)) {
				const info = await lstat(dir.at(entry)).catch(() => null);
				if (
					info?.isDirectory()
						? !(dir !== tpm && entry === "tpm2") &&
							(await readdir(dir.at(entry))).length > 0
						: info?.isFile() && info.size > 0 && !known(entry)
				)
					out.push(entry);
			}
		};
		const machine = await openDir(join(deps.swtpmDir, plain(uuid)));
		try {
			if (machine) await look(machine, () => false);
			if (tpm)
				await look(tpm, (entry) => FirmwareFileName.safeParse(entry).success);
		} finally {
			await closeDir(machine);
		}
		return out;
	}

	/**
	 * Keeps a copy of everything of the machine, live, staged and set aside by a commit, and removes nothing: asked before libvirt
	 * deletes a machine with its files for neod. Refused when the folder holds something there would be no copy of.
	 */
	async function keep(args: {
		name: string;
		uuid: string;
	}): Promise<string | null> {
		return withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async (dirs) => {
				const unknown = await unknownTpm(args.uuid, dirs.tpm);
				if (unknown.length > 0)
					throw new NeoError(
						"CONFLICT",
						`The folder of the TPM state of ${args.name} holds something neod keeps no copy of (${unknown.slice(0, 3).join(", ").slice(0, 120)}), so nothing was changed. Move it out of /var/lib/libvirt/swtpm/${args.uuid} on that box by hand, then try again`,
					);
				const live = (await slotsOf(args.name, args.uuid, dirs))
					.filter((s) => s.live)
					.map((s) => doomedOf(s, s.name));
				let kept: string | null = null;
				for (const files of [
					live,
					await sidesOf(args.uuid, dirs, NEW_SUFFIX),
					await sidesOf(args.uuid, dirs, PREV_SUFFIX),
				])
					kept = (await aside(args.uuid, files)) ?? kept;
				return kept;
			},
		);
	}

	/** One write step at a time (I-2): two callers (a job's retry, a sweep, a move) can never interleave their renames. */
	let writing: Promise<unknown> = Promise.resolve();
	function serial<T>(work: () => Promise<T>): Promise<T> {
		const run = writing.then(work, work);
		writing = run.catch(() => {});
		return run;
	}

	return {
		unitNames: [],
		ops: {
			async "vm.firmware.read"(args) {
				return read(args);
			},
			async "vm.firmware.write"(args) {
				const kept = await serial(() => {
					if (args.step === "stage") return stage(args);
					if (args.step === "commit") return commit(args);
					if (args.step === "settle") return settle(args);
					if (args.step === "discard")
						return discardStaged(args, { aside: true });
					if (args.step === "keep") return keep(args);
					return revert(args);
				});
				return { ok: true as const, ...(kept ? { kept } : {}) };
			},
		},
	};
}

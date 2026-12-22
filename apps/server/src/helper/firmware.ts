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
import { FIXED } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import { openConfined, procResolveFd, type ResolveFd } from "./paths.js";

// The UEFI and TPM state of a machine (D9). Read: the NVRAM file and the regular files of the swtpm directory, copied
// out so a backup can hold them. Write (restore): libvirt has no API to set either, so the helper writes them, and only
// these two places: `<nvramDir>/<name>_VARS.qcow2` and the regular files of `<swtpmDir>/<uuid>/tpm2/`. A write is three
// steps: `stage` puts the new files beside the old ones as `<file>.neo-new`, `commit` swaps them in (the old ones go to
// `.neo-prev` and are deleted at the end, and put back if the swap fails half way), `revert` undoes a stage. Nothing
// is written while the domain runs. No path comes from the caller: names are checked, directories are fixed.
//
// Confinement (I-1): the swtpm directory of a machine belongs to the swtpm user, and the NVRAM folder's parent to the
// libvirt user, so either may swap a folder for a symlink while the helper (root) works. The helper therefore opens
// every folder once (O_DIRECTORY | O_NOFOLLOW, one component at a time, starting at a root-owned folder) and does all
// file operations through `/proc/self/fd/<n>/<name>`: the kernel resolves the descriptor, not the path, so a later swap
// of the folder's name changes nothing. A name is one plain component and the last component is never followed.
//
// Who owns which file (fix round 3): `.neo-new` is the staged copy of a backup (anyone may delete it, the backup has it);
// `.neo-prev`/`.neo-none` is the kept state of a restore that is not settled, and only `revert` (puts it back) and `settle`
// (deletes it) touch it; `stage` refuses while it is there. The NVRAM folder holds every machine's file, so what the helper
// leaves there carries the machine's UUID as well (`<name>_VARS.qcow2.neo-prev-<uuid>`): a later machine of the same name
// never sees, blocks on or deletes the files of an earlier one. Every write step runs alone (one at a time in this process),
// so two callers can never interleave their renames. `commit` and `revert` replace live files only when they hold what the
// caller says (`expect`): state a guest has written since is never replaced.

export const NEW_SUFFIX = ".neo-new";
export const PREV_SUFFIX = ".neo-prev";
/** An empty marker beside a file that a kept commit created (there was nothing before it): a revert removes the file. */
export const NONE_SUFFIX = ".neo-none";
const NVRAM_SUFFIX = "_VARS.qcow2";

export interface FirmwareDeps {
	nvramDir: string;
	swtpmDir: string;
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
	/** A test seam: called at the points where a folder could be swapped (after the folders are open, before each rename). */
	hook?: (point: "opened" | "rename") => Promise<void> | void;
	maxBytes: number;
}

export const defaultFirmwareDeps = (): FirmwareDeps => ({
	nvramDir: FIXED.nvramDir,
	swtpmDir: FIXED.swtpmDir,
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
		const entries = await readdir(deps.swtpmRunDir).catch(() => []);
		if (entries.some((entry) => entry.includes(`-${name}-swtpm`)))
			throw new NeoError("CONFLICT", `${name}'s TPM is running`);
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
		await unlink(path).catch((error) => {
			if (code(error) !== "ENOENT") throw error;
		});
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

	/** The regular files (one link) of a folder that end in `suffix`, as names without it. */
	async function withSuffix(dir: Dir, suffix: string): Promise<string[]> {
		const out: string[] = [];
		for (const entry of await readdir(dir.path).catch(() => [])) {
			if (!entry.endsWith(suffix)) continue;
			const info = await lstat(dir.at(entry));
			if (info.isFile()) out.push(entry.slice(0, -suffix.length));
		}
		return out;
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

	/** The live files of a machine as `vm.firmware.read` sees them (the same files), each by its hash. */
	async function fingerprint(
		name: string,
		dirs: { nvram: Dir | null; tpm: Dir | null },
	): Promise<Record<string, string>> {
		const out: Record<string, string> = {};
		if (dirs.nvram) {
			const file = nvramName(name);
			if (await exists(dirs.nvram.at(file)))
				out.nvram = await hashOf(dirs.nvram, file);
		}
		if (dirs.tpm)
			for (const entry of await readdir(dirs.tpm.path)) {
				if (
					!FirmwareFileName.safeParse(entry).success ||
					entry.endsWith(NEW_SUFFIX) ||
					entry.endsWith(PREV_SUFFIX) ||
					entry.endsWith(NONE_SUFFIX)
				)
					continue;
				const info = await lstat(dirs.tpm.at(entry));
				if (!info.isFile() || info.nlink > 1) continue;
				out[`tpm/${entry}`] = await hashOf(dirs.tpm, entry);
			}
		return out;
	}

	/** Refuses (CONFLICT) when the live files do not hold what the caller expects: the machine has run since. */
	async function assertExpected(
		args: { name: string; expect?: FirmwareFingerprint },
		dirs: { nvram: Dir | null; tpm: Dir | null },
	): Promise<void> {
		if (!args.expect) return;
		const live = await fingerprint(args.name, dirs);
		const want = args.expect;
		const keys = new Set([...Object.keys(live), ...Object.keys(want)]);
		for (const key of keys)
			if (live[key] !== want[key])
				throw new NeoError(
					"CONFLICT",
					`The UEFI and TPM state of ${args.name} ${FIRMWARE_CHANGED}; nothing was changed`,
				);
	}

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
	}): Promise<void> {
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
		// Only this stage's own leftovers go first (`.neo-new` of an abandoned stage), so commit never mixes two backups.
		await discardStaged(args);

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
			// A stage that fails half way leaves nothing behind (the caller only discards a stage that returned).
			await discardStaged(args).catch(() => {});
			throw error;
		}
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

	/** Deletes the staged files (`.neo-new`) of this machine and nothing else. A running machine does not use them. */
	async function discardStaged(args: {
		name: string;
		uuid: string;
	}): Promise<void> {
		await withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async ({ nvram, tpm }) => {
				const gone = (dir: Dir, entry: string) =>
					unlink(dir.at(entry)).catch((error) => {
						if (code(error) !== "ENOENT") throw error;
					});
				if (nvram)
					for (const entry of await nvramSides(nvram, args.uuid, [NEW_SUFFIX]))
						await gone(nvram, entry);
				if (tpm)
					for (const entry of await readdir(tpm.path))
						if (
							entry.endsWith(NEW_SUFFIX) &&
							FirmwareFileName.safeParse(entry.slice(0, -NEW_SUFFIX.length))
								.success
						)
							await gone(tpm, entry);
			},
		);
	}

	async function commit(args: {
		name: string;
		uuid: string;
		keep?: boolean;
		expect?: FirmwareFingerprint;
	}): Promise<void> {
		await withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async ({ nvram, tpm }) => {
				const file = nvramName(args.name);
				const tag = tagOf(args.uuid);
				const stagedNvram =
					nvram !== null &&
					(await exists(nvram.at(`${file}${NEW_SUFFIX}${tag}`)));
				const stagedTpm = tpm === null ? [] : await withSuffix(tpm, NEW_SUFFIX);
				// first: a commit that was done already (its answer lost) is told so, also while the machine runs (m-3)
				if (!stagedNvram && stagedTpm.length === 0)
					throw new NeoError("NOT_FOUND", "Nothing is staged");
				await assertStopped(args.name, args.uuid);
				// Kept files before a commit are the half of an earlier commit that stopped between two renames: a second one would
				// move a new file over the kept old one (m-7). The revert of that earlier one puts it right.
				if ((await keptFiles(args.uuid, { nvram, tpm })).length > 0)
					throw new NeoError(
						"CONFLICT",
						`An earlier commit of the UEFI and TPM state of ${args.name} did not finish; nothing was changed`,
					);
				await assertExpected(args, { nvram, tpm });

				const plan: { dir: Dir; name: string; tag: string }[] = [];
				if (stagedNvram && nvram) plan.push({ dir: nvram, name: file, tag });
				if (tpm !== null && stagedTpm.length > 0) {
					for (const name of stagedTpm) plan.push({ dir: tpm, name, tag: "" });
					// State the new set does not have must not stay beside it (a stale volatile state would not fit the new files).
					for (const entry of await readdir(tpm.path)) {
						if (
							entry.endsWith(NEW_SUFFIX) ||
							entry.endsWith(PREV_SUFFIX) ||
							entry.endsWith(NONE_SUFFIX) ||
							stagedTpm.includes(entry) ||
							!FirmwareFileName.safeParse(entry).success
						)
							continue;
						const info = await lstat(tpm.at(entry));
						if (info.isFile() && info.nlink > 1)
							throw new NeoError("INVALID", `${entry} has more than one link`);
						if (info.isFile()) plan.push({ dir: tpm, name: entry, tag: "" });
					}
				}
				const at = (
					e: { dir: Dir; name: string; tag: string },
					suffix: string,
				) => e.dir.at(`${e.name}${suffix}${e.tag}`);
				const swaps: { dir: Dir; name: string; tag: string; had: boolean }[] =
					[];
				try {
					for (const entry of plan) {
						await deps.hook?.("rename");
						const path = entry.dir.at(entry.name);
						const had = await exists(path);
						if (had) await rename(path, at(entry, PREV_SUFFIX));
						swaps.push({ ...entry, had });
						if (await exists(at(entry, NEW_SUFFIX)))
							await rename(at(entry, NEW_SUFFIX), path);
					}
				} catch (error) {
					// Put the old files back, newest swap first; what was moved in is deleted here (the files are gone from `.neo-new`).
					for (const swap of swaps.reverse()) {
						const path = swap.dir.at(swap.name);
						const prev = at(swap, PREV_SUFFIX);
						if (await exists(prev)) {
							await unlink(path).catch(() => {});
							await rename(prev, path).catch(() => {});
						} else if (!swap.had) {
							await unlink(path).catch(() => {});
						}
					}
					throw error;
				}
				if (args.keep) {
					// The replaced files stay (`.neo-prev`) and a file that is new gets a marker, so that `revert` can put the old state back
					// until `settle` says it is final.
					try {
						for (const swap of swaps)
							if (!swap.had)
								await writeNew(
									swap.dir,
									`${swap.name}${NONE_SUFFIX}${swap.tag}`,
									Buffer.alloc(0),
									null,
								);
					} catch (error) {
						for (const swap of swaps)
							await unlink(at(swap, NONE_SUFFIX)).catch(() => {});
						throw error;
					}
					return;
				}
				for (const swap of swaps)
					await unlink(at(swap, PREV_SUFFIX)).catch(() => {});
			},
		);
	}

	/**
	 * Deletes staged files and puts back the kept state of a commit (or files a failed commit moved aside). With `expect`, a kept
	 * state is put back only over live files that still hold what the commit wrote: a machine that has run since keeps its state.
	 */
	async function revert(args: {
		name: string;
		uuid: string;
		expect?: FirmwareFingerprint;
	}): Promise<void> {
		await assertStopped(args.name, args.uuid);
		await withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async ({ nvram, tpm }) => {
				if ((await keptFiles(args.uuid, { nvram, tpm })).length > 0)
					await assertExpected(args, { nvram, tpm });
				const tag = tagOf(args.uuid);
				const targets: { dir: Dir; name: string; tag: string }[] = [];
				if (nvram)
					targets.push({ dir: nvram, name: nvramName(args.name), tag });
				if (tpm !== null)
					for (const entry of await readdir(tpm.path)) {
						const base = entry.endsWith(NEW_SUFFIX)
							? entry.slice(0, -NEW_SUFFIX.length)
							: entry.endsWith(PREV_SUFFIX)
								? entry.slice(0, -PREV_SUFFIX.length)
								: entry.endsWith(NONE_SUFFIX)
									? entry.slice(0, -NONE_SUFFIX.length)
									: null;
						if (base !== null && FirmwareFileName.safeParse(base).success)
							targets.push({ dir: tpm, name: base, tag: "" });
					}
				const at = (
					e: { dir: Dir; name: string; tag: string },
					suffix: string,
				) => e.dir.at(`${e.name}${suffix}${e.tag}`);
				const seen = new Set<string>();
				for (const target of targets) {
					const { dir, name } = target;
					const key = `${dir.path}/${name}`;
					if (seen.has(key)) continue;
					seen.add(key);
					await unlink(at(target, NEW_SUFFIX)).catch((error) => {
						if (code(error) !== "ENOENT") throw error;
					});
					if (await exists(at(target, PREV_SUFFIX))) {
						await unlink(dir.at(name)).catch(() => {});
						await rename(at(target, PREV_SUFFIX), dir.at(name));
					}
					// a file a kept commit made new: there was nothing before it, so nothing is put back
					if (await exists(at(target, NONE_SUFFIX))) {
						await unlink(dir.at(name)).catch((error) => {
							if (code(error) !== "ENOENT") throw error;
						});
						await unlink(at(target, NONE_SUFFIX));
					}
				}
			},
		);
	}

	/**
	 * The restore is final: the files a kept commit left (`.neo-prev`, `.neo-none`) are deleted. Nothing to settle is fine. A running
	 * machine does not use them, so it does not wait for a stop (m-3); in the NVRAM folder only the files tagged with this UUID go.
	 */
	async function settle(args: { name: string; uuid: string }): Promise<void> {
		await withDirs(
			args.uuid,
			{ nvram: false, tpm: false },
			undefined,
			async (dirs) => {
				for (const { dir, entry } of await keptFiles(args.uuid, dirs)) {
					const info = await lstat(dir.at(entry));
					if (info.isFile()) await unlink(dir.at(entry));
				}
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
				await serial(async () => {
					if (args.step === "stage") await stage(args);
					else if (args.step === "commit") await commit(args);
					else if (args.step === "settle") await settle(args);
					else if (args.step === "discard") await discardStaged(args);
					else await revert(args);
				});
				return { ok: true as const };
			},
		},
	};
}

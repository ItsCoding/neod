import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
	chmod,
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { MOUNT_ROOT, ReencryptProgress } from "@neo/shared";
import {
	PB_DIR,
	PB_ESP_JOURNAL,
	PB_REENCRYPT_FILE,
	PB_RUN,
	PB_STATE,
} from "../preboot/paths.js";
import { readPrebootConfig } from "../preboot-host/config.js";
import { loadKeyFile } from "../secrets/keyfile.js";
import { wrapKeyForRecovery } from "../secrets/recovery.js";
import {
	mountFsTypes,
	readStateLockConfig,
	STATE_MOUNT_POINT,
	UNLOCK_RUN_DIR,
} from "./config.js";
import {
	DATA_HEADER_FOLDER,
	HEADER_FOLDER,
	type HeaderStore,
} from "./header-backup.js";
import { headerPendingPath } from "./header-list.js";
import type { RecoveryDeps } from "./recovery-cli.js";

// The real parts behind `RecoveryDeps` (recovery-cli.ts has the logic and the tests with fakes). Each takes its places as options so a
// test can point them at temp folders; nothing here runs cryptsetup in a test.

export const RECOVERY_DIR = `${STATE_MOUNT_POINT}/recovery`;
/** Preboot hosts: the recovery files are in the encrypted root, in the folder the unlock environment is built from (never copied into the image). */
export const PREBOOT_RECOVERY_DIR = `${PB_DIR}/recovery`;
/** The marker `neo-preboot` leaves while the owner has not been shown the recovery key. */
export const RECOVERY_UNSEEN = "recovery-key.unseen";
const CRYPTSETUP = "/usr/sbin/cryptsetup";
const RUN_TIMEOUT_MS = 10 * 60_000;

/** Runs cryptsetup with a fixed environment; a secret goes to its stdin only. Its messages are not shown (they can name devices, never secrets). */
export function runCryptsetup(args: string[], stdin?: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(CRYPTSETUP, args, {
			stdio: ["pipe", "ignore", "ignore"],
			env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
		});
		const kill = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);
		child.on("error", (e) => {
			clearTimeout(kill);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(kill);
			resolve(code ?? 1);
		});
		child.stdin.on("error", () => {
			// the child ended before it read everything: its exit code says what happened
		});
		child.stdin.end(stdin ?? "");
	});
}

/** The network file systems neo's shares are mounted as. */
const SHARE_TYPES = new Set(["nfs", "nfs4", "cifs"]);

/** How long the first look at an automounted share may take (a NAS that is down makes a hard mount hang). */
const TOUCH_MS = 10_000;

/**
 * Whether `path` is a mount point of a network file system in `/proc/self/mountinfo`. A share that is down (NAS rebooting, network)
 * leaves its folder under `/mnt/neo` as an empty directory of the volume: writing there would put the "backup" on the disk it is
 * meant to survive, and hide it as soon as the share is mounted again. neo's shares are automounts: until something looks at one,
 * mountinfo lists only the placeholder (`autofs`), so the share is looked at first (that mounts it), then mountinfo is read; an
 * autofs line with no network file system on top after that is a share that did not mount.
 */
export async function shareMounted(
	path: string,
	readMountinfo: () => Promise<string> = () =>
		readFile("/proc/self/mountinfo", "utf8"),
	touch: (path: string) => Promise<unknown> = (p) => readdir(p),
	touchMs = TOUCH_MS,
): Promise<boolean> {
	try {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				touch(path),
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error("timed out")), touchMs);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
		return SHARE_TYPES.has(mountFsTypes(await readMountinfo()).get(path) ?? "");
	} catch {
		return false;
	}
}

/** What `readFromServer` uses (a test supplies its own). */
export interface ReadIo {
	/** `O_DIRECT`, or undefined where the platform has none. */
	direct: number | undefined;
	open: typeof open;
	readFile: typeof readFile;
}

const realReadIo: ReadIo = { direct: constants.O_DIRECT, open, readFile };

/**
 * Reads a file the way a header copy must be read back: from the file server, not from this host's cache. After `fsync` and a
 * close a normal read of an NFS file is served from the client's page cache, which proves the encryption round trip but not what
 * the NAS holds. `O_DIRECT` bypasses the cache (on NFS and CIFS it needs no alignment). A file system that does not take it
 * (EINVAL, EOPNOTSUPP) is read normally: that is the best this host can do there.
 */
export async function readFromServer(
	path: string,
	io: ReadIo = realReadIo,
): Promise<Buffer> {
	if (io.direct !== undefined) {
		try {
			const file = await io.open(path, constants.O_RDONLY | io.direct);
			try {
				return await file.readFile();
			} finally {
				await file.close();
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EINVAL" && code !== "EOPNOTSUPP" && code !== "ENOTSUP")
				throw error;
		}
	}
	return io.readFile(path);
}

export interface FolderStoreOptions {
	/** Runs a file operation with neo's identity (the NAS squashes root to nobody). Default: as the caller is. */
	runAs?: <T>(fn: () => Promise<T>) => Promise<T>;
	/** Whether the share is mounted (default: always, for a test's plain folder). */
	mounted?: () => Promise<boolean>;
	/** How a copy is read back (default: `readFromServer`). */
	readIo?: ReadIo;
}

/** The identity of a file's owner for the duration of `fn`: effective gid and uid are set, then put back. */
export const runAsOwnerOf = (
	path: string,
): (<T>(fn: () => Promise<T>) => Promise<T>) => runAsUser(() => stat(path));

/** The same for an identity that is asked for each time. */
export function runAsUser(
	who: () => Promise<{ uid: number; gid: number }>,
): <T>(fn: () => Promise<T>) => Promise<T> {
	return async (fn) => {
		const owner = await who();
		const euid = process.geteuid?.();
		const egid = process.getegid?.();
		// Not root (a test, a dev machine) or already that user: nothing to switch.
		if (
			euid === undefined ||
			egid === undefined ||
			(euid === owner.uid && egid === owner.gid) ||
			euid !== 0
		)
			return fn();
		process.setegid?.(owner.gid);
		process.seteuid?.(owner.uid);
		try {
			return await fn();
		} finally {
			process.seteuid?.(0);
			process.setegid?.(egid);
		}
	};
}

/**
 * A folder of the share, as a store of header backups. Every operation runs as neo's user and only while the share is mounted. A
 * write goes through a temp name: written, flushed to the NAS (fsync), renamed, and the folder flushed too, so a half file is never
 * taken for a backup and a rename that succeeded is on the NAS and not only in the client's cache.
 */
export function folderHeaderStore(
	dir: string,
	where: string,
	opts: FolderStoreOptions = {},
): HeaderStore {
	const share = where.split("/")[0] ?? where;
	const run = opts.runAs ?? (<T>(fn: () => Promise<T>) => fn());
	const guarded = <T>(fn: () => Promise<T>): Promise<T> =>
		run(async () => {
			if (opts.mounted && !(await opts.mounted()))
				throw new Error(
					`the share ${share} is not mounted (the NAS is down or the share is not set up)`,
				);
			return fn();
		});
	return {
		where,
		write: (name, data) =>
			guarded(async () => {
				await mkdir(dir, { recursive: true, mode: 0o700 });
				const temp = join(dir, `.${name}.part`);
				const file = await open(temp, "w", 0o600);
				try {
					await file.writeFile(data);
					await file.sync();
				} finally {
					await file.close();
				}
				await rename(temp, join(dir, name));
				const folder = await open(dir, "r");
				try {
					await folder.sync();
				} finally {
					await folder.close();
				}
			}),
		read: (name) => guarded(() => readFromServer(join(dir, name), opts.readIo)),
		list: () =>
			guarded(async () => {
				const names = await readdir(dir).catch(() => [] as string[]);
				const out: { name: string; size: number; at: number }[] = [];
				for (const name of names) {
					const s = await stat(join(dir, name)).catch(() => null);
					if (s?.isFile()) out.push({ name, size: s.size, at: s.mtimeMs });
				}
				return out;
			}),
		remove: (name) => guarded(() => rm(join(dir, name))),
	};
}

/** The copies of the data disks' headers on a share, written as neod's user and only while the share is mounted. */
export function dataHeaderStore(
	mount: string,
	owner: { uid: number; gid: number },
): HeaderStore {
	const share = join(MOUNT_ROOT, mount);
	return folderHeaderStore(
		join(share, DATA_HEADER_FOLDER),
		`${mount}/${DATA_HEADER_FOLDER}`,
		{
			runAs: runAsUser(async () => owner),
			mounted: () => shareMounted(share),
		},
	);
}

/** The folder of the header backups on the share, in the host's view: `<mount root>/<share of the Docker backups>/neo-luks-header`. */
export function headerFolderOf(
	mount: string,
	mountRoot: string = MOUNT_ROOT,
): string {
	return join(mountRoot, mount, HEADER_FOLDER);
}

export interface RecoveryHostOptions {
	/** The unlocked volume (`/srv/neo-state`): the recovery files are in its `recovery` folder. On a preboot host: `/etc/neo/preboot/recovery`. */
	recoveryDir?: string;
	/**
	 * Preboot host: the device comes from /etc/neo/preboot.conf, the recovery files are in `PREBOOT_RECOVERY_DIR`, and the commands know
	 * about the background encryption pass and the "recovery key not written down yet" marker.
	 */
	preboot?: boolean;
	/** Preboot: the config file and the pass's progress file; tests give their own. */
	prebootConf?: string;
	reencryptFile?: string;
	/** Preboot, in place: the copy of the progress that survived a restart, the step record on the ESP, and how the header is read (tests). */
	lastFile?: string;
	journalFile?: string;
	luksDump?: (device: string) => Promise<string | null>;
	/** Preboot, in place: runs `neo-preboot inplace finish` (tests). */
	finishInplace?: () => Promise<number>;
	dbPath: string;
	keyPath: string;
	mountRoot?: string;
	cryptsetup?: RecoveryDeps["cryptsetup"];
	readLine: RecoveryDeps["readLine"];
	privateRoot?: string;
	now?: () => number;
	/** Gives the open file to a user (tests count the calls; the real one is `fchown`: never by path, which follows links). */
	chown?: (
		file: FileHandle,
		path: string,
		uid: number,
		gid: number,
	) => Promise<void>;
	/** How the share's files are reached as neo's user, and whether the share is mounted (tests; default: the real ones). */
	runAs?: FolderStoreOptions["runAs"];
	mounted?: (mount: string) => Promise<boolean>;
}

/**
 * The recovery key and neo's recovery code sit on the unlocked volume. Below root nothing may read them (review 5, concern 1): the
 * folder is 0700 and the files 0600, owned by whoever runs this (root), and none is a link. Anything wider is refused, not read.
 */
export class RecoveryFolderError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RecoveryFolderError";
	}
}

/** A small text of root's own in a private folder; null when it is not there, an error when somebody else could read it. */
export const readPrivate = async (
	dir: string,
	name: string,
): Promise<string | null> => {
	const uid = process.getuid?.();
	const dirStat = await lstat(dir).catch(() => null);
	if (!dirStat) return null;
	const where = `${dir}/${name}`;
	if (
		!dirStat.isDirectory() ||
		(dirStat.mode & 0o077) !== 0 ||
		(uid !== undefined && dirStat.uid !== uid)
	)
		throw new RecoveryFolderError(
			`${dir} is not private (it must be a folder of mode 0700 owned by root): chmod 700 ${dir}, then run this again`,
		);
	const fileStat = await lstat(join(dir, name)).catch(() => null);
	if (!fileStat) return null;
	if (
		!fileStat.isFile() ||
		(fileStat.mode & 0o077) !== 0 ||
		(uid !== undefined && fileStat.uid !== uid)
	)
		throw new RecoveryFolderError(
			`${where} is not private (it must be a plain file of mode 0600 owned by root): chmod 600 ${where}, then run this again`,
		);
	try {
		return (await readFile(join(dir, name), "utf8")).trim() || null;
	} catch {
		return null;
	}
};

/** The share the Docker backups use (their repository password is the one in the kit), or null while no backup share is set up. */
export async function headerShareOf(dbPath: string): Promise<string | null> {
	// loaded when needed: a native module that does not load must not stop `neo-unlock` itself
	let close: (() => void) | undefined;
	try {
		const { openDb } = await import("../db/open.js");
		const { readDockerBackup } = await import("../backups/docker/settings.js");
		const db = openDb(dbPath);
		close = () => db.$client.close();
		return readDockerBackup(db).target?.mount ?? null;
	} catch {
		return null;
	} finally {
		close?.();
	}
}

/** The restic password out of neo's vault, or null when there is none or the vault cannot be opened (the kit says it is missing). */
export async function resticPasswordOf(
	dbPath: string,
	keyPath: string,
): Promise<string | null> {
	let close: (() => void) | undefined;
	try {
		const { openDb } = await import("../db/open.js");
		const { PASSWORD_SECRET } = await import("../backups/docker/settings.js");
		const { SecretStore } = await import("../secrets/store.js");
		const db = openDb(dbPath);
		close = () => db.$client.close();
		const store = new SecretStore(db, loadKeyFile(keyPath));
		return store.get(PASSWORD_SECRET)?.reveal() ?? null;
	} catch {
		return null;
	} finally {
		close?.();
	}
}

/**
 * Makes a new file `path` with `data`, in a folder that someone else (neo) can write to: root must not follow a link that was
 * planted at that name, nor hand a file over by its path. The name is removed first (a link goes, its target is untouched), the
 * file is created with O_EXCL and O_NOFOLLOW, and its owner and mode are set on the open file.
 */
export async function writeFresh(
	path: string,
	data: string,
	mode: number,
	owner?: {
		uid: number;
		gid: number;
		chown?: (
			file: FileHandle,
			path: string,
			uid: number,
			gid: number,
		) => Promise<void>;
	},
): Promise<void> {
	await rm(path, { force: true });
	const file = await open(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		mode,
	);
	try {
		await file.writeFile(data);
		if (owner)
			await (owner.chown ?? ((f, _p, uid, gid) => f.chown(uid, gid)))(
				file,
				path,
				owner.uid,
				owner.gid,
			);
		await file.chmod(mode);
		await file.sync();
	} finally {
		await file.close();
	}
}

/**
 * Whether the background encryption pass is running or paused: `/run/neo-preboot/reencrypt.json`. A file that is there but cannot be
 * read as progress counts as running (the safe answer: no header copy is made); an absent file is not.
 */
export async function reencryptRunning(
	path: string = PB_REENCRYPT_FILE,
): Promise<boolean> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (e) {
		return (e as NodeJS.ErrnoException).code !== "ENOENT";
	}
	try {
		const p = ReencryptProgress.safeParse(JSON.parse(text));
		return (
			!p.success || p.data.state === "running" || p.data.state === "paused"
		);
	} catch {
		return true;
	}
}

// ---- an in-place encryption that may not be finished ----------------------------------------------------------------------------
//
// On a host that is encrypted in place the header describes a disk that is half converted until the pass has ended AND the finish
// (recovery key, markers, step record) is done. The LUKS header is the source of truth (`online-reencrypt` in the dump), and the files
// are only hints that can be missing: after a restart the progress file of /run does not exist until the unit has started, a pass that
// failed is tried again every 30 s, and the step record on the ESP says `encrypt-*` until the finish wrote `encrypt-finished`. So on
// such a host everything that cannot be read, and everything that is not clearly "done", counts as unfinished: no header copy is made.

export const PB_LAST_PROGRESS_FILE = `${PB_STATE}/reencrypt.last.json`;
/** The step record of the in-place encryption on the ESP (mounted at /boot/efi). */
export const ESP_JOURNAL_FILE = `/boot/efi/${PB_ESP_JOURNAL}`;
const UNFINISHED_STEPS = new Set([
	"encrypt-requested",
	"encrypt-initializing",
	"encrypt-running",
]);

export interface InplaceChecks {
	progress: string;
	last: string;
	journal: string;
	/** The text of `cryptsetup luksDump` of the volume, or null when it cannot be read. */
	luksDump: () => Promise<string | null>;
}

/** A progress file: absent → "none"; readable and valid → its state; anything else → "unreadable". */
async function progressState(
	path: string,
): Promise<"none" | "unreadable" | ReencryptProgress["state"]> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ENOENT"
			? "none"
			: "unreadable";
	}
	try {
		const p = ReencryptProgress.safeParse(JSON.parse(text));
		return p.success ? p.data.state : "unreadable";
	} catch {
		return "unreadable";
	}
}

/** The `Requirements` of a luksDump name `online-reencrypt` while the pass has not ended. */
export const dumpShowsReencrypt = (dump: string): boolean =>
	/online-reencrypt/.test(dump);

/**
 * Whether the pass itself is over: no progress file says running or paused, and the header shows no `online-reencrypt`. A header that
 * cannot be read counts as "not over". The recovery key can be made once this is true.
 */
export async function inplacePassEnded(c: InplaceChecks): Promise<boolean> {
	for (const f of [c.progress, c.last]) {
		const s = await progressState(f);
		if (s === "running" || s === "paused" || s === "unreadable") return false;
	}
	const dump = await c.luksDump().catch(() => null);
	return dump !== null && !dumpShowsReencrypt(dump);
}

/**
 * Whether anything says the in-place encryption is not finished (fail closed): a progress file (of this boot or the copy that
 * survived the restart) that is not `done` or cannot be read, `online-reencrypt` in the header, a step record that is not past
 * `encrypt-running`, is missing, or cannot be read, a header that cannot be read.
 */
export async function inplaceReencryptRunning(
	c: InplaceChecks,
): Promise<boolean> {
	for (const f of [c.progress, c.last]) {
		const s = await progressState(f);
		if (s !== "none" && s !== "done") return true;
	}
	const dump = await c.luksDump().catch(() => null);
	if (dump === null || dumpShowsReencrypt(dump)) return true;
	let journal: string;
	try {
		journal = await readFile(c.journal, "utf8");
	} catch {
		// DECISION (M9): a step record that is not there counts as "not finished", like one that cannot be read. This function only runs
		// for an in-place host (`layout: inplace`), whose step record on the ESP stays for the life of the host (`encrypt-finished` is
		// its last word, the initramfs hook takes its presence as "in place"), so a missing file means the ESP is not mounted or the
		// record was lost, and then nothing proves the pass is over. The header dump above is only one witness; a header copy taken
		// during an online re-encryption cannot be used to unlock the disk, so a wrong "finished" costs far more than a refused copy.
		return true;
	}
	const step = /"step":"([a-z-]+)"/.exec(journal)?.[1];
	return step === undefined || UNFINISHED_STEPS.has(step);
}

/** `cryptsetup luksDump <device>` as text (at most 1 MiB), or null when it fails. Never prints a key: the dump has none. */
export function runLuksDump(device: string): Promise<string | null> {
	return new Promise((resolve) => {
		const child = spawn(CRYPTSETUP, ["luksDump", device], {
			stdio: ["ignore", "pipe", "ignore"],
			env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
		});
		let out = "";
		const kill = setTimeout(() => child.kill("SIGKILL"), 60_000);
		child.stdout.on("data", (d: Buffer) => {
			if (out.length < 1024 * 1024) out += d.toString("utf8");
		});
		child.on("error", () => {
			clearTimeout(kill);
			resolve(null);
		});
		child.on("close", (code) => {
			clearTimeout(kill);
			resolve(code === 0 ? out : null);
		});
	});
}

/** `neo-preboot inplace finish` (the finish that needs no password: markers, step record, image). Resolves with its exit code. */
export function runInplaceFinish(): Promise<number> {
	return new Promise((resolve) => {
		const child = spawn("/usr/local/sbin/neo-preboot", ["inplace", "finish"], {
			stdio: ["ignore", "ignore", "ignore"],
			env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
		});
		const kill = setTimeout(() => child.kill("SIGKILL"), 20 * 60_000);
		child.on("error", () => {
			clearTimeout(kill);
			resolve(1);
		});
		child.on("close", (code) => {
			clearTimeout(kill);
			resolve(code ?? 1);
		});
	});
}

function inplaceChecks(
	o: RecoveryHostOptions,
	partUuid: string,
): InplaceChecks {
	const device = `/dev/disk/by-partuuid/${partUuid.toLowerCase()}`;
	return {
		progress: o.reencryptFile ?? PB_REENCRYPT_FILE,
		last: o.lastFile ?? PB_LAST_PROGRESS_FILE,
		journal: o.journalFile ?? ESP_JOURNAL_FILE,
		luksDump: () => (o.luksDump ?? runLuksDump)(device),
	};
}

export function realRecoveryDeps(o: RecoveryHostOptions): RecoveryDeps {
	const dir =
		o.recoveryDir ?? (o.preboot ? PREBOOT_RECOVERY_DIR : RECOVERY_DIR);
	const pendingPath = headerPendingPath(o.dbPath);
	return {
		config: o.preboot
			? () => readPrebootConfig(o.prebootConf)
			: () => readStateLockConfig(),
		cryptsetup: o.cryptsetup ?? runCryptsetup,
		privateRoot: o.privateRoot ?? (o.preboot ? PB_RUN : UNLOCK_RUN_DIR),
		...(o.preboot
			? {
					reencryptRunning: async () => {
						let conf: Awaited<ReturnType<typeof readPrebootConfig>>;
						try {
							conf = await readPrebootConfig(o.prebootConf);
						} catch {
							return true;
						}
						if (conf?.layout !== "inplace")
							return reencryptRunning(o.reencryptFile);
						return inplaceReencryptRunning(inplaceChecks(o, conf.partUuid));
					},
					reencryptEnded: async () => {
						try {
							const conf = await readPrebootConfig(o.prebootConf);
							return (
								conf?.layout === "inplace" &&
								(await inplacePassEnded(inplaceChecks(o, conf.partUuid)))
							);
						} catch {
							return false;
						}
					},
					finishInplace: o.finishInplace ?? runInplaceFinish,
					recoveryKeyFiles: {
						staged: () => readPrivate(dir, "recovery-key.new"),
						stage: async (text: string) => {
							await mkdir(dir, { recursive: true, mode: 0o700 });
							await chmod(dir, 0o700);
							await writeFresh(
								join(dir, "recovery-key.tmp"),
								`${text}\n`,
								0o600,
							);
							await rename(
								join(dir, "recovery-key.tmp"),
								join(dir, "recovery-key.new"),
							);
						},
						commit: async () => {
							await rename(
								join(dir, "recovery-key.new"),
								join(dir, "recovery-key"),
							);
							await writeFresh(join(dir, RECOVERY_UNSEEN), "", 0o600);
						},
					},
					recoveryKeyShown: async () => {
						await rm(join(dir, RECOVERY_UNSEEN), { force: true });
					},
				}
			: {}),
		headerStore: async () => {
			const mount = await headerShareOf(o.dbPath);
			if (!mount) return null;
			const folder = headerFolderOf(mount, o.mountRoot);
			// neo's own share writes run as neo's user; the NAS squashes root. The share must be a mounted network file system.
			return folderHeaderStore(folder, `${mount}/${HEADER_FOLDER}`, {
				runAs: o.runAs ?? runAsOwnerOf(o.keyPath),
				mounted: o.mounted
					? () => (o.mounted as (m: string) => Promise<boolean>)(mount)
					: () => shareMounted(join(o.mountRoot ?? MOUNT_ROOT, mount)),
			});
		},
		headerPending: {
			set: async () => {
				// root writes in neo's folder: never through a link that neo may have put there
				await writeFresh(
					pendingPath,
					`${new Date((o.now ?? Date.now)()).toISOString()}\n`,
					0o644,
				);
			},
			clear: async () => {
				await rm(pendingPath, { force: true });
			},
		},
		material: async () => ({
			recoveryKey: await readPrivate(dir, "recovery-key"),
			resticPassword: await resticPasswordOf(o.dbPath, o.keyPath),
			neoRecoveryCode: await readPrivate(dir, "neo-recovery-code"),
		}),
		rotateNeoRecoveryCode: async () => {
			// The data key stays; only its wrap changes. The new blob replaces the old one in one rename, then the code is kept on the volume.
			const { recoveryCode, blob } = wrapKeyForRecovery(loadKeyFile(o.keyPath));
			const blobPath = `${o.keyPath}.recovery`;
			// This runs as root: the new blob keeps the owner of the one it replaces (neo's files are neo:neo; install/verify.sh and
			// `neo secrets recover` expect that). The code file below is root's own and stays so.
			const owner = await stat(blobPath).catch(() => stat(o.keyPath));
			await writeFresh(`${blobPath}.new`, `${blob}\n`, 0o600, {
				uid: owner.uid,
				gid: owner.gid,
				...(o.chown ? { chown: o.chown } : {}),
			});
			await rename(`${blobPath}.new`, blobPath);
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await chmod(dir, 0o700);
			const codePath = join(dir, "neo-recovery-code");
			await writeFile(`${codePath}.new`, `${recoveryCode}\n`, { mode: 0o600 });
			await rename(`${codePath}.new`, codePath);
			return recoveryCode;
		},
		readLine: o.readLine,
		readFile: (path) => readFile(path),
		now: o.now ?? Date.now,
	};
}

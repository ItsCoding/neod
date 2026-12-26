import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
	chmod,
	chown,
	lchown,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRealDocker, type DockerDriver } from "@neo/host";
import {
	DEFAULT_DOCKER_BACKUP_FOLDER,
	itemTag,
	NEO_ITEM_ID,
	NfsExport,
	NfsServer,
	ShareRelPath,
	StorageLayout,
} from "@neo/shared";
import Database from "better-sqlite3";
import { signEverybodyOut } from "../auth/sign-outs.js";
import {
	resticFailure,
	resticRun,
	resticSnapshots,
	type Snapshot,
	SnapshotListError,
} from "../backups/docker/restic.js";
import { stampOf } from "../backups/docker/service.js";
import { restoreConversations } from "../backups/neo-self/conversations-stream.js";
import {
	NEO_ENV_FILE,
	neoSelfPathsFromEnv,
	restoredPathOf,
	SELF_MOUNTS,
	SELF_TREE,
	stagingBaseOf,
} from "../backups/neo-self/paths.js";
import { CONVERSATIONS_NOT_READ } from "../backups/neo-self/restore.js";
import {
	BEFORE_PREFIX,
	type SwapDeps,
	swapIn,
} from "../backups/neo-self/swap.js";
import { realSwapDeps } from "../backups/neo-self/system.js";
import { wallOptions } from "../stacks/wall-options.js";
import { backupFolderCandidates } from "../storage/defaults.js";

// `neo backups restore-self`: the way back after a total loss. On a fresh install of neo, as root, it opens the backup repository
// (an NFS share it mounts read-only for the time of the restore, or a folder that is there already), lists the backups of neo,
// restores the newest (or the chosen) one into the staging folder and makes the same swap the Backups app makes for a restore in
// place: neo stops, its database, vault key and folders are replaced (what they replace is kept), neo starts, its health is
// checked. The repository password is read from the terminal (no echo) or from standard input; it is never an argument.

/** What the command answers with (documented in docs/backups-disaster-recovery.md). */
export const RESTORE_SELF_EXIT = {
	/** neo is restored and answers. */
	done: 0,
	/** Anything else that went wrong; the message says what. Nothing was replaced unless the message says it was put back. */
	failed: 1,
	/** The arguments are wrong. */
	usage: 2,
	/** Not run as root. */
	notRoot: 4,
	/** neo already has an owner and `--yes` was not given. */
	hasOwner: 5,
	/** The repository holds no backup of neo (or not the one asked for). */
	noBackup: 6,
	/** The repository cannot be opened: not found, or the password is wrong. */
	noRepo: 7,
} as const;

export const RESTORE_SELF_USAGE =
	"Usage: neo backups restore-self [--share <server>:/<export> --folder <folder on the share> [--nfs-version 3|4|4.1|4.2] | --repo <path of the repository>] [--snapshot <id>] [--yes]   (root only; the repository password is asked for, or read from standard input)";

export interface RestoreSelfIo {
	out(line: string): void;
	err(line: string): void;
	/** One line, the repository password: no echo on a terminal, never part of argv. */
	readRepoPassword(): Promise<string>;
	/** One line, typed with echo; absent when there is no terminal. */
	ask?(question: string): Promise<string>;
}

export interface RestoreSelfDeps {
	uid(): number;
	docker: Pick<DockerDriver, "runOnce" | "runOnceStream">;
	/** Mounts an NFS export read-only on `dir`. */
	mount(
		spec: { server: string; export: string; version: string },
		dir: string,
	): Promise<void>;
	unmount(dir: string): Promise<void>;
	/** A private folder for the mount, restic's cache and its env file; removed afterwards. */
	tempDir(): Promise<string>;
	swapDeps(
		env: Record<string, string | undefined>,
		log: (line: string) => void,
	): Promise<SwapDeps>;
	now(): number;
}

const run = (file: string, args: string[]): Promise<void> =>
	new Promise((resolve, reject) => {
		execFile(file, args, { timeout: 120_000 }, (error, _out, stderr) =>
			error
				? reject(new Error(stderr.trim().split("\n").at(-1) || error.message))
				: resolve(),
		);
	});

export const realRestoreSelfDeps = (): RestoreSelfDeps => ({
	uid: () => process.getuid?.() ?? -1,
	// started by `neo` with neo.env in its environment (install/bin/neo)
	docker: createRealDocker(wallOptions(process.env)),
	mount: (spec, dir) =>
		run("/usr/bin/mount", [
			"-t",
			"nfs",
			"-o",
			`vers=${spec.version},ro,nolock,proto=tcp,noexec,nosuid,nodev,timeo=150,retrans=3,retry=1`,
			`${spec.server}:${spec.export}`,
			dir,
		]),
	unmount: (dir) => run("/usr/bin/umount", [dir]),
	tempDir: () => mkdtemp(join(tmpdir(), "neo-restore-self-")),
	swapDeps: (env, log) => realSwapDeps(env, log),
	now: Date.now,
});

type Source =
	| {
			kind: "share";
			server: string;
			export: string;
			version: string;
			folder: string;
	  }
	| { kind: "repo"; path: string }
	| { kind: "ask" };

interface Parsed {
	source: Source;
	snapshot: string | null;
	yes: boolean;
}

const NFS_VERSIONS = ["3", "4", "4.1", "4.2"];

/** The arguments after `backups restore-self`; a string is the reason they are wrong. */
export function parseRestoreSelfArgs(args: string[]): Parsed | string {
	let share: string | null = null;
	let folder: string | null = null;
	let repo: string | null = null;
	let snapshot: string | null = null;
	let version = "3";
	let yes = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] as string;
		const value = (): string | null => {
			const next = args[i + 1];
			if (next === undefined || next.startsWith("--")) return null;
			i += 1;
			return next;
		};
		if (arg === "--yes") yes = true;
		else if (
			arg === "--share" ||
			arg === "--folder" ||
			arg === "--repo" ||
			arg === "--snapshot" ||
			arg === "--nfs-version"
		) {
			const v = value();
			if (v === null) return `${arg} needs a value`;
			if (arg === "--share") share = v;
			else if (arg === "--folder") folder = v;
			else if (arg === "--repo") repo = v;
			else if (arg === "--snapshot") snapshot = v;
			else version = v;
		} else if (arg === "--password" || arg.startsWith("--password="))
			return "The repository password is never given as an argument: it is asked for, or read from standard input";
		else return `Unknown argument ${arg}`;
	}
	if (snapshot !== null && !/^[a-f0-9]{8,64}$/.test(snapshot))
		return "--snapshot wants the id of a backup (8 to 64 hexadecimal characters)";
	if (!NFS_VERSIONS.includes(version))
		return "--nfs-version is 3, 4, 4.1 or 4.2";
	if (repo !== null && (share !== null || folder !== null))
		return "Give either --share with --folder, or --repo";
	if (repo !== null) {
		if (
			!/^\/[A-Za-z0-9._/ -]{1,300}$/.test(repo) ||
			repo.split("/").some((s) => s === "." || s === "..")
		)
			return "--repo wants an absolute path without '..'";
		return {
			source: { kind: "repo", path: repo.replace(/\/+$/, "") || "/" },
			snapshot,
			yes,
		};
	}
	if (share !== null) return withShare(share, folder, version, snapshot, yes);
	if (folder !== null) return "--folder goes with --share";
	return { source: { kind: "ask" }, snapshot, yes };
}

function withShare(
	share: string,
	folder: string | null,
	version: string,
	snapshot: string | null,
	yes: boolean,
): Parsed | string {
	const at = /^([^:/\s]{1,200}):(\/.*)$/.exec(share);
	const server = NfsServer.safeParse(at?.[1]);
	const exported = NfsExport.safeParse(at?.[2]);
	if (!server.success || !exported.success)
		return "--share wants <server>:/<export>, for example nas.example.org:/volume1/backups";
	const rel = ShareRelPath.safeParse(folder ?? DEFAULT_DOCKER_BACKUP_FOLDER);
	if (!rel.success)
		return "--folder wants a plain folder below the share (no '..')";
	return {
		source: {
			kind: "share",
			server: server.data,
			export: exported.data,
			version,
			folder: rel.data,
		},
		snapshot,
		yes,
	};
}

/**
 * True when the database at `path` has an owner (the first-run setup was done). A missing database and one without the table have
 * none. A database that cannot be read (locked, corrupt, no permission) counts as having one: the guard that asks for `--yes`
 * must not be skipped because the look failed.
 */
export function hasOwner(path: string): boolean {
	if (!existsSync(path)) return false;
	let client: Database.Database | null = null;
	try {
		client = new Database(path, { readonly: true, fileMustExist: true });
		return (
			(client.prepare("select count(*) as n from owner").get() as { n: number })
				.n > 0
		);
	} catch (error) {
		return !/no such table/i.test(String(error));
	} finally {
		client?.close();
	}
}

/** The calls of `process` that `runAs` uses (a stand-in in a test). */
export interface UserSwitch {
	geteuid?(): number;
	getegid?(): number;
	seteuid?(id: number): void;
	setegid?(id: number): void;
	getgroups?(): number[];
	setgroups?(ids: number[]): void;
}

/** Runs `work` (synchronous) as the user `uid`:`gid`, in no other group, then goes back. */
export function runAs<T>(
	uid: number,
	gid: number,
	work: () => T,
	ids: UserSwitch = process,
): T {
	const user = ids.geteuid?.();
	const group = ids.getegid?.();
	if (user === undefined || group === undefined || user === uid) return work();
	const groups = ids.getgroups?.();
	// the groups first: once the user is switched, they cannot be
	ids.setgroups?.([gid]);
	ids.setegid?.(gid);
	try {
		ids.seteuid?.(uid);
		return work();
	} finally {
		ids.seteuid?.(user);
		ids.setegid?.(group);
		if (groups) ids.setgroups?.(groups);
	}
}

/** What may help when the database of a backup cannot be prepared, by the error code; "" where nothing is known to. */
export function prepareAdvice(why: string, stagingRoot: string): string {
	if (/^(NOT_A_FILE|SQLITE_(CORRUPT|NOTADB|ERROR))/.test(why))
		return " Try an older backup with --snapshot.";
	if (/^(EACCES|EPERM|ENOSPC|SQLITE_(CANTOPEN|READONLY|FULL|IOERR))/.test(why))
		return ` neod's user must be able to write in ${stagingRoot}, and there must be free space.`;
	return "";
}

/**
 * Makes the staging folder where it is missing. What it makes is `uid:gid`'s, the folders above it included; a folder that was
 * there already keeps its owner.
 */
export async function makeStagingRoot(
	root: string,
	uid: number,
	gid: number,
	own: (path: string, uid: number, gid: number) => Promise<void> = lchown,
): Promise<void> {
	const made = await mkdir(root, { recursive: true, mode: 0o750 });
	if (made === undefined) return;
	const top = resolve(made).length;
	for (let dir = resolve(root); dir.length >= top; dir = dirname(dir))
		await own(dir, uid, gid);
}

/** Gives a restored tree to neo: no devices, sockets or pipes, no set-uid bits, every entry owned by `uid:gid`. */
export async function giveTreeTo(
	dir: string,
	uid: number,
	gid: number,
): Promise<void> {
	const info = await lstat(dir);
	if (info.isSymbolicLink()) {
		await lchown(dir, uid, gid);
		return;
	}
	if (!info.isDirectory() && !info.isFile()) {
		await rm(dir, { force: true });
		return;
	}
	await chown(dir, uid, gid);
	await chmod(dir, (info.mode & 0o777) | (info.isDirectory() ? 0o700 : 0o600));
	if (info.isDirectory())
		for (const name of await readdir(dir))
			await giveTreeTo(join(dir, name), uid, gid);
}

const LINE_MAX = 200;

/** The storage layout the database at `path` holds, read-only; null when there is none, it is damaged or the database cannot be read. */
export function readStoredLayout(path: string): StorageLayout | null {
	if (!existsSync(path)) return null;
	let client: Database.Database | null = null;
	try {
		client = new Database(path, { readonly: true, fileMustExist: true });
		const row = client
			.prepare("select value from setting where key = 'storage.layout'")
			.get() as { value: string } | undefined;
		if (!row) return null;
		const parsed = StorageLayout.safeParse(JSON.parse(row.value));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	} finally {
		client?.close();
	}
}

const isRepository = (dir: string): boolean => existsSync(join(dir, "config"));

/**
 * The folder of the Docker backups' repository on a mounted share when the owner gave no --folder: the box's folder of the storage
 * layout (when this neod has one), then the folder from before the storage rule; on a fresh install there is no layout, so a folder
 * `<box>/backups/docker` at the top of the share is looked for. Two of them are not guessed between.
 */
async function findRepoFolder(
	mounted: string,
	layout: StorageLayout | null,
): Promise<{ folder: string } | { ambiguous: string[] }> {
	const [legacy] = backupFolderCandidates(null, "docker") as [string];
	for (const folder of backupFolderCandidates(layout, "docker"))
		if (isRepository(join(mounted, folder))) return { folder };
	const found: string[] = [];
	let names: string[] = [];
	try {
		names = (await readdir(mounted, { withFileTypes: true }))
			.filter((e) => e.isDirectory() && !e.name.startsWith("."))
			.map((e) => e.name)
			.sort()
			.slice(0, 200);
	} catch {
		// an unreadable share has no repository to find; restic says so when the legacy folder is opened
	}
	for (const name of names) {
		const folder = `${name}/backups/docker`;
		if (
			ShareRelPath.safeParse(folder).success &&
			isRepository(join(mounted, folder))
		)
			found.push(folder);
	}
	if (found.length > 1) return { ambiguous: found };
	return { folder: found[0] ?? legacy };
}

export async function restoreSelf(
	args: string[],
	env: Record<string, string | undefined>,
	io: RestoreSelfIo,
	deps: RestoreSelfDeps = realRestoreSelfDeps(),
): Promise<number> {
	const X = RESTORE_SELF_EXIT;
	if (deps.uid() !== 0) {
		io.err(
			"neo backups restore-self must run as root: sudo neo backups restore-self",
		);
		return X.notRoot;
	}
	const parsed = parseRestoreSelfArgs(args);
	if (typeof parsed === "string") {
		io.err(parsed);
		io.err(RESTORE_SELF_USAGE);
		return X.usage;
	}
	const paths = neoSelfPathsFromEnv(env);

	// a neo with an owner is a neo with data: a restore replaces it (the replaced data is kept, but the owner must say yes)
	if (hasOwner(paths.db)) {
		io.err(
			"This neod already has an owner. Restoring a backup replaces its database, vault key and folders.",
		);
		io.err(
			`What is replaced is kept in ${paths.restoredRoot}/neo-before-<date>, and neod restarts.`,
		);
		io.err(
			"This command does not stop your Docker stacks. Their containers use the project folders that are replaced: stop them first, and start them again once neod is back.",
		);
		if (!parsed.yes) {
			io.err(
				"Nothing was changed. Run the command again with --yes if you want that.",
			);
			return X.hasOwner;
		}
	}

	const image = env.NEO_RESTIC_IMAGE;
	if (!image) {
		io.err(
			`NEO_RESTIC_IMAGE is not set (the installer writes it into ${NEO_ENV_FILE}); is Docker installed by this release?`,
		);
		return X.failed;
	}

	let source = parsed.source;
	// a --folder is used as given; without one the repository is looked for (the box's folder, then the legacy one)
	let folderGiven = args.includes("--folder");
	if (source.kind === "ask") {
		if (!io.ask) {
			io.err(
				"Say where the repository is: --share <server>:/<export> --folder <folder>, or --repo <path>",
			);
			io.err(RESTORE_SELF_USAGE);
			return X.usage;
		}
		const where = (
			await io.ask(
				"Repository: an NFS share as <server>:/<export>, or the path of its folder: ",
			)
		).trim();
		if (where.startsWith("/") && !where.includes(":")) {
			const again = parseRestoreSelfArgs(["--repo", where]);
			if (typeof again === "string") {
				io.err(again);
				return X.usage;
			}
			source = again.source;
		} else {
			const folder = (
				await io.ask(
					`Folder on the share (empty: look for it, else ${DEFAULT_DOCKER_BACKUP_FOLDER}): `,
				)
			).trim();
			folderGiven = folder !== "";
			const again = parseRestoreSelfArgs([
				"--share",
				where,
				...(folder ? ["--folder", folder] : []),
			]);
			if (typeof again === "string") {
				io.err(again);
				return X.usage;
			}
			source = again.source;
		}
	}

	if (source.kind === "ask") return X.usage;
	const password = (await io.readRepoPassword()).trim();
	if (!/^[A-Za-z0-9_-]{32,128}$/.test(password)) {
		io.err(
			"That is not a repository password of neod (32 or more letters, digits, - and _). Copy it from where you kept it outside neod.",
		);
		return X.noRepo;
	}

	const tmp = await deps.tempDir();
	let mounted: string | null = null;
	try {
		let repoDir: string;
		if (source.kind === "share") {
			mounted = join(tmp, "share");
			await mkdir(mounted, { mode: 0o700 });
			io.out(`Mounting ${source.server}:${source.export} read-only...`);
			try {
				await deps.mount(source, mounted);
			} catch (error) {
				const dir = mounted;
				mounted = null;
				await rm(dir, { recursive: true, force: true });
				io.err(
					`The share could not be mounted: ${(error as Error).message.slice(0, LINE_MAX)}`,
				);
				return X.noRepo;
			}
			let folder = source.folder;
			if (!folderGiven) {
				const looked = await findRepoFolder(
					mounted,
					readStoredLayout(paths.db),
				);
				if ("ambiguous" in looked) {
					io.err(
						`This share holds the Docker backups of more than one box: ${looked.ambiguous.join(", ")}. Say which one with --folder.`,
					);
					return X.noRepo;
				}
				folder = looked.folder;
				if (folder !== source.folder) io.out(`The repository is in ${folder}.`);
			}
			repoDir = join(mounted, folder);
		} else repoDir = source.path as string;

		const cacheDir = join(tmp, "cache");
		const setup = {
			docker: deps.docker,
			image,
			repoDir,
			cacheDir,
			scratchDir: tmp,
			password,
		};
		const probe = await resticRun(setup, ["cat", "config"], {
			readOnlyRepo: true,
		});
		if (probe.code !== 0) {
			io.err(resticFailure(probe.lines, probe.code));
			return X.noRepo;
		}
		let listed: Snapshot[];
		try {
			listed = await resticSnapshots(setup, ["--tag", itemTag(NEO_ITEM_ID)]);
		} catch (error) {
			// restic's own failure is a repository that cannot be opened; a list that cannot be read says nothing about the backups in it
			if (error instanceof SnapshotListError && error.reason === "restic") {
				io.err(error.message);
				return X.noRepo;
			}
			io.err(
				`The list of backups in this repository could not be read: ${error instanceof Error ? error.message : String(error)}`,
			);
			return X.failed;
		}
		const mine = listed
			.filter(
				(s) =>
					s.tags.includes(itemTag(NEO_ITEM_ID)) &&
					s.paths.some((p) => p === SELF_TREE || p.startsWith(`${SELF_TREE}/`)),
			)
			.sort((a, b) => b.time - a.time);
		if (mine.length === 0) {
			io.err("The repository holds no backup of neod.");
			return X.noBackup;
		}
		io.out(`Backups of neod in this repository: ${mine.length}`);
		for (const s of mine.slice(0, 10))
			io.out(`  ${s.id.slice(0, 8)}  ${new Date(s.time).toISOString()}`);
		const chosen = parsed.snapshot
			? mine.find((s) => s.id.startsWith(parsed.snapshot as string))
			: mine[0];
		if (!chosen) {
			io.err(`There is no backup of neod with the id ${parsed.snapshot}.`);
			return X.noBackup;
		}
		io.out(
			`Restoring the backup of ${new Date(chosen.time).toISOString()} (${chosen.id.slice(0, 8)}).`,
		);

		const swapDeps = await deps.swapDeps(env, (line) => io.out(line));
		const stagingBase = stagingBaseOf(paths.stagingRoot);
		await makeStagingRoot(paths.stagingRoot, swapDeps.neoUid, swapDeps.neoGid);
		await mkdir(stagingBase, { recursive: true, mode: 0o700 });
		await chown(stagingBase, swapDeps.neoUid, swapDeps.neoGid);
		await chmod(stagingBase, 0o700);
		let stagingId = stampOf(deps.now(), "UTC");
		const taken = async (id: string) =>
			(await lstat(join(stagingBase, id)).then(
				() => true,
				() => false,
			)) ||
			(await lstat(join(paths.restoredRoot, `${BEFORE_PREFIX}${id}`)).then(
				() => true,
				() => false,
			));
		for (let n = 2; await taken(stagingId); n += 1)
			stagingId = `${stampOf(deps.now(), "UTC")}-${n}`;
		const staged = join(stagingBase, stagingId);
		await mkdir(staged, { mode: 0o700 });
		await chown(staged, swapDeps.neoUid, swapDeps.neoGid);
		const restored = await resticRun(
			setup,
			["restore", chosen.id, "--target", "/out"],
			{
				readOnlyRepo: true,
				mounts: [
					{ source: staged, target: "/out", readOnly: false, type: "bind" },
				],
				onLine: (line) => {
					if (!line.startsWith("{")) io.out(line.slice(0, LINE_MAX));
				},
			},
		);
		if (restored.code !== 0) {
			await rm(staged, { recursive: true, force: true });
			io.err(resticFailure(restored.lines, restored.code));
			return X.failed;
		}
		if (
			!(await restoreConversations({
				setup,
				snapshot: chosen,
				folder: staged,
				signal: new AbortController().signal,
				log: (line) => io.err(line),
			}))
		)
			io.err(`${CONVERSATIONS_NOT_READ}.`);
		await giveTreeTo(staged, swapDeps.neoUid, swapDeps.neoGid);
		// the repository is not needed any more
		if (mounted) {
			await deps.unmount(mounted).catch(() => {});
			mounted = null;
		}

		// Before the database is put in place, everybody is signed out of it, as neod's user. A backup without a database is
		// refused by the swap.
		const database = SELF_MOUNTS.find((m) => m.swap === "database");
		const stagedDb =
			database && join(restoredPathOf(staged, database), "neo.db");
		const why =
			stagedDb && existsSync(stagedDb)
				? runAs(swapDeps.neoUid, swapDeps.neoGid, () =>
						signEverybodyOut(stagedDb, deps.now()),
					)
				: null;
		if (why !== null) {
			await rm(staged, { recursive: true, force: true });
			io.err(
				`The database of this backup could not be prepared (${why}); nothing was changed.${prepareAdvice(why, paths.stagingRoot)}`,
			);
			return X.failed;
		}
		const result = await swapIn(stagingId, { ...swapDeps, settleMs: 0 });
		io.out(result.message);
		if (result.keptAside)
			io.out(`What was replaced is kept in ${result.keptAside}`);
		if (result.ok)
			io.out(
				"Everybody is signed out; each browser is approved again (the power button, or sudo neo device approve with the code the page shows). All API tokens are ended: connect Claude Code and the iPhone upload again, and add Memory’s computers again. Then look through Memory’s answers: a computer you add again says its own No and “Only facts” again, one that is gone cannot.",
			);
		if (result.ok && result.healthy) {
			io.out(
				"neod is restored. Open it in the browser and sign in with your own password (the backup's owner).",
			);
			return X.done;
		}
		io.err(
			result.ok
				? "neod was restored but does not answer yet; look at: journalctl -u neo"
				: "The restore did not go through.",
		);
		return X.failed;
	} catch (error) {
		io.err(
			error instanceof Error
				? error.message.slice(0, 300)
				: "The restore failed.",
		);
		return X.failed;
	} finally {
		if (mounted) await deps.unmount(mounted).catch(() => {});
		await rm(tmp, { recursive: true, force: true }).catch(() => {});
	}
}

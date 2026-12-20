import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
} from "node:fs/promises";
import { join } from "node:path";
import {
	dbCopyName,
	NEO_UPDATE,
	NEO_UPDATE_PATHS,
	NeoError,
	type NeoRunKind,
	type NeoRunStatusFile,
	type ReleaseArch,
	ReleaseVersion,
	releaseArchOf,
} from "@neo/shared";
import { extractTarGz } from "../updates/extract.js";
import { scanRelease } from "../updates/release.js";
import { idOf } from "./firmware.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import { openConfined, procResolveFd, type ResolveFd } from "./paths.js";

// neo's self-update, root side (wave 2, lane UN; docs/superpowers/specs/updates-neo-as-built.md). Three operations, none of
// which takes a path or a command from the caller:
//
//   neo.update.stage {sha256}  Reads the one fixed file neo wrote (`/var/lib/neo/updates/pending.tar.gz`, opened through a handle:
//                              a regular file, owned by neo, nobody else may write it), copies it into a root-owned folder while
//                              hashing it, compares the hash with the one the owner gave, checks every header of the archive,
//                              and unpacks it to `/var/lib/neo-update/staged` (root, 0700). From the copy on, nothing neo can
//                              write is read again, so there is no window between the check and the use.
//   neo.update.apply {}        Checks that `staged` is what `stage` left (root-owned, not writable by others, the installer is
//                              a regular file of root's) and starts the transient unit `neo-update` with the fixed command
//                              `/usr/local/lib/neo/update/run.sh <run id>`. The run id is made here.
//   neo.update.rollback        Starts the same unit with `rollback.sh <run id> <release> <with-db|no-db>`; `release` must be
//                              a folder of `/opt/neo/releases` other than the active one, and the database copy a regular
//                              file `pre-update-<release>.db` in neo's backup folder.
//
// The installer then runs as root in a systemd unit of its own, outside this helper's sandbox and outside neo.service, so it
// survives the restart of neo. That is root code execution of whatever release the owner uploaded: neo is root-equivalent by
// spec 4.1 and this changes nothing about that; what the checks above bound is accidents (a corrupt or wrong file, a tarball
// that writes outside its folder, a race between a check and a use), not an owner who chooses to install hostile code.

export interface NeoUpdateDeps {
	/** neo-owned: where the finished upload `pending.tar.gz` lies. */
	uploadsDir: string;
	/** neo-owned: the copies of the database. */
	backupsDir: string;
	/** root-owned: the copy of the release, `staged/`, `status.json`, `install.log`. */
	rootDir: string;
	releasesDir: string;
	/** `/opt/neo/current` (a symlink `releases/<version>`). */
	currentLink: string;
	scriptsDir: string;
	passwd: string;
	neoUser: string;
	/** The owner the root-owned things must have (root; a test runs as itself). */
	rootUid: number;
	systemdRun: string;
	systemctl: string;
	run: RunChild;
	resolveFd: ResolveFd;
	hostArch: ReleaseArch | null;
	now: () => number;
	newRunId: () => string;
	maxBytes: number;
}

export const defaultNeoUpdateDeps = (): NeoUpdateDeps => ({
	uploadsDir: NEO_UPDATE_PATHS.uploads,
	backupsDir: NEO_UPDATE_PATHS.backups,
	rootDir: NEO_UPDATE_PATHS.root,
	releasesDir: NEO_UPDATE_PATHS.releases,
	currentLink: "/opt/neo/current",
	scriptsDir: NEO_UPDATE_PATHS.scripts,
	passwd: FIXED.passwd,
	neoUser: "neo",
	rootUid: 0,
	systemdRun: FIXED.systemdRun,
	systemctl: FIXED.systemctl,
	run: runChild,
	resolveFd: procResolveFd,
	hostArch: releaseArchOf(process.arch),
	now: Date.now,
	newRunId: () => randomBytes(8).toString("hex"),
	maxBytes: NEO_UPDATE.MAX_BYTES,
});

const PENDING_NAME = "pending";
const PENDING_SUFFIX = ".tar.gz";
const COPY = "release.tar.gz";
const STAGED = "staged";
const STATUS = "status.json";
const LOG = "install.log";
const UNIT = NEO_UPDATE_PATHS.unit;
/**
 * The fixed units of Settings > Updates > apt (install stage 69). Their installer and dpkg would meet this installer on the
 * same lock, so no update starts while one of them runs; the apt module refuses the other way round.
 */
const APT_UNIT_FILES = [
	"neo-apt-check.service",
	"neo-apt-upgrade.service",
	"neo-apt-simulate.service",
	"neo-apt-security-on.service",
	"neo-apt-security-off.service",
] as const;

/** No group and no other write bit. */
const closed = (mode: number): boolean => (mode & 0o022) === 0;

export function createNeoUpdateModule(deps: NeoUpdateDeps): OpsModule {
	let busy = false;
	const exclusive = async <T>(
		what: string,
		fn: () => Promise<T>,
	): Promise<T> => {
		if (busy)
			throw new NeoError(
				"CONFLICT",
				`Another update step is running (${what})`,
			);
		busy = true;
		try {
			return await fn();
		} finally {
			busy = false;
		}
	};

	const at = (name: string) => join(deps.rootDir, name);

	/** The folder of root's state: a real directory, owned by root, nobody else may write it. Never made here (the installer does). */
	async function checkRoot(): Promise<void> {
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(deps.rootDir);
		} catch {
			throw new NeoError(
				"UNAVAILABLE",
				"The update folder does not exist: run the installer of this release once by hand",
			);
		}
		if (!info.isDirectory() || info.uid !== deps.rootUid || !closed(info.mode))
			throw new NeoError("UNAVAILABLE", "The update folder is not root's");
	}

	async function writeStatus(status: NeoRunStatusFile): Promise<void> {
		const tmp = at(`.${STATUS}.tmp`);
		await rm(tmp, { force: true });
		const handle = await open(
			tmp,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o644,
		);
		try {
			await handle.writeFile(`${JSON.stringify(status)}\n`);
			await handle.chmod(0o644);
		} finally {
			await handle.close();
		}
		await rename(tmp, at(STATUS));
	}

	async function neoUid(): Promise<number> {
		const id = idOf(await readFile(deps.passwd, "utf8"), deps.neoUser);
		if (id === null)
			throw new NeoError("UNAVAILABLE", "The neo user was not found");
		return id;
	}

	async function unitActive(): Promise<boolean> {
		const out = await deps.run({
			file: deps.systemctl,
			args: [
				"--no-pager",
				"--no-ask-password",
				"is-active",
				"--quiet",
				`${UNIT}.service`,
			],
			timeoutMs: 15_000,
			maxOutputBytes: 1024,
			label: "systemctl",
		});
		return out.code === 0;
	}

	/** True while one of the apt units is starting, running or stopping (an `active (exited)` unit of an earlier run is not). */
	async function aptRunning(): Promise<boolean> {
		const out = await deps.run({
			file: deps.systemctl,
			args: [
				"--no-pager",
				"--no-ask-password",
				"show",
				"-p",
				"Id",
				"-p",
				"LoadState",
				"-p",
				"ActiveState",
				"-p",
				"SubState",
				"--",
				...APT_UNIT_FILES,
			],
			timeoutMs: 15_000,
			maxOutputBytes: 16 * 1024,
			label: "systemctl",
		});
		// Fail closed: not knowing whether apt runs is a reason not to start.
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "systemd did not answer");
		for (const block of out.stdout.split(/\n\s*\n/)) {
			const fields = new Map<string, string>();
			for (const line of block.split("\n")) {
				const at = line.indexOf("=");
				if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
			}
			if (fields.get("LoadState") !== "loaded") continue;
			const active = fields.get("ActiveState");
			if (
				active === "activating" ||
				active === "deactivating" ||
				active === "reloading" ||
				(active === "active" && fields.get("SubState") === "running")
			)
				return true;
		}
		return false;
	}

	/** What a staged tree must look like before anything runs it. */
	async function checkStaged(): Promise<string> {
		const root = at(STAGED);
		const mustBeRoots = async (
			path: string,
			kind: "dir" | "file",
		): Promise<void> => {
			let info: Awaited<ReturnType<typeof lstat>>;
			try {
				info = await lstat(path);
			} catch {
				throw new NeoError("NOT_FOUND", "There is no staged release");
			}
			const typeOk = kind === "dir" ? info.isDirectory() : info.isFile();
			if (!typeOk || info.uid !== deps.rootUid || !closed(info.mode))
				throw new NeoError("INVALID", "The staged release is not intact");
		};
		await mustBeRoots(root, "dir");
		await mustBeRoots(join(root, "neo"), "dir");
		await mustBeRoots(join(root, "neo", "install"), "dir");
		await mustBeRoots(join(root, "neo", "install", "install.sh"), "file");
		await mustBeRoots(join(root, "neo", "VERSION"), "file");
		const version = (
			await readFile(join(root, "neo", "VERSION"), "utf8")
		).replace(/\n$/, "");
		const parsed = ReleaseVersion.safeParse(version);
		if (!parsed.success)
			throw new NeoError(
				"INVALID",
				"The staged release has an unexpected version",
			);
		return parsed.data;
	}

	async function checkScript(name: string): Promise<string> {
		const path = join(deps.scriptsDir, name);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(path);
		} catch {
			throw new NeoError(
				"UNAVAILABLE",
				"The update scripts are not installed: run the installer of this release once by hand",
			);
		}
		if (
			!info.isFile() ||
			info.uid !== deps.rootUid ||
			!closed(info.mode) ||
			(info.mode & 0o100) === 0
		)
			throw new NeoError("UNAVAILABLE", "The update scripts are not root's");
		return path;
	}

	/** Starts the transient unit with `command` and its arguments; the log goes to a file of root's that neo can read. */
	async function startUnit(
		description: string,
		command: string[],
	): Promise<void> {
		const out = await deps.run({
			file: deps.systemdRun,
			args: [
				"--no-ask-password",
				"--quiet",
				`--unit=${UNIT}`,
				`--description=${description}`,
				"--collect",
				"--no-block",
				`--property=StandardOutput=file:${at(LOG)}`,
				"--property=StandardError=inherit",
				"--",
				...command,
			],
			timeoutMs: 20_000,
			maxOutputBytes: 4096,
			label: "systemd-run",
		});
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "The update could not be started");
	}

	async function begin(kind: NeoRunKind, version: string): Promise<string> {
		await checkRoot();
		if (await unitActive())
			throw new NeoError("CONFLICT", "An update is already running");
		if (await aptRunning())
			throw new NeoError(
				"CONFLICT",
				"A package update is running on the host; wait until it is done",
			);
		const runId = deps.newRunId();
		await writeStatus({
			runId,
			kind,
			state: "starting",
			exitCode: null,
			version,
			message: null,
			at: deps.now(),
		});
		return runId;
	}

	async function failStart(
		runId: string,
		kind: NeoRunKind,
		version: string,
		error: unknown,
	): Promise<never> {
		await writeStatus({
			runId,
			kind,
			state: "failed",
			exitCode: null,
			version,
			message: "The unit could not be started",
			at: deps.now(),
		}).catch(() => {});
		throw error;
	}

	async function stage({ sha256 }: { sha256: string }) {
		return exclusive("staging", async () => {
			await checkRoot();
			const owner = await neoUid();
			const { handle } = await openConfined(
				deps.uploadsDir,
				PENDING_NAME,
				PENDING_SUFFIX,
				deps.resolveFd,
			);
			const partial = at(`${COPY}.partial`);
			const copy = at(COPY);
			const stagedPartial = at(`${STAGED}.partial`);
			const cleanup = async () => {
				await rm(partial, { force: true });
				await rm(copy, { force: true });
				await rm(stagedPartial, { recursive: true, force: true });
			};
			try {
				const info = await handle.stat();
				if (info.uid !== owner || !closed(info.mode))
					throw new NeoError("INVALID", "The uploaded file is not neod's");
				if (info.size < 1 || info.size > deps.maxBytes)
					throw new NeoError(
						"INVALID",
						"The uploaded file has an unexpected size",
					);
				await cleanup();
				// Copy while hashing: what is hashed is what lies in the root-owned copy.
				const hash = createHash("sha256");
				const out = await open(
					partial,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					0o600,
				);
				let copied = 0;
				try {
					const source = handle.createReadStream({
						autoClose: false,
						start: 0,
					});
					for await (const chunk of source) {
						const buffer = chunk as Buffer;
						copied += buffer.length;
						if (copied > deps.maxBytes)
							throw new NeoError(
								"INVALID",
								"The uploaded file is larger than allowed",
							);
						hash.update(buffer);
						await writeAll(out, buffer);
					}
					await out.sync();
				} finally {
					await out.close();
				}
				if (hash.digest("hex") !== sha256)
					throw new NeoError(
						"INVALID",
						"The checksum does not match the uploaded file",
					);
				await rename(partial, copy);

				const scan = await scanRelease(createReadStream(copy));
				if (deps.hostArch !== null && scan.arch !== deps.hostArch)
					throw new NeoError(
						"INVALID",
						`This release is built for ${scan.arch}, this host is ${deps.hostArch}`,
					);
				await mkdir(stagedPartial, { mode: 0o700 });
				const done = await extractTarGz(createReadStream(copy), stagedPartial);
				if (done.entries !== scan.entries)
					throw new NeoError(
						"INTERNAL",
						"The unpacked release does not match its scan",
					);
				await rm(at(STAGED), { recursive: true, force: true });
				await rename(stagedPartial, at(STAGED));
				await rm(copy, { force: true });
				return scan;
			} catch (error) {
				await cleanup().catch(() => {});
				throw error;
			} finally {
				await handle.close().catch(() => {});
			}
		});
	}

	async function apply(_args: Record<string, never>) {
		return exclusive("starting", async () => {
			await checkRoot();
			const version = await checkStaged();
			const script = await checkScript("run.sh");
			const runId = await begin("update", version);
			try {
				await startUnit(`neod update to ${version}`, [script, runId]);
			} catch (error) {
				return failStart(runId, "update", version, error);
			}
			return { runId };
		});
	}

	async function rollback({
		release,
		restoreDatabase,
	}: {
		release: string;
		restoreDatabase: boolean;
	}) {
		return exclusive("starting", async () => {
			await checkRoot();
			const names: string[] = [];
			for (const name of await readdir(deps.releasesDir).catch(
				() => [] as string[],
			)) {
				if (name.startsWith(".")) continue;
				const info = await lstat(join(deps.releasesDir, name)).catch(
					() => null,
				);
				if (
					info?.isDirectory() &&
					info.uid === deps.rootUid &&
					closed(info.mode)
				)
					names.push(name);
			}
			const active = (await readlink(deps.currentLink).catch(() => "")).replace(
				/^releases\//,
				"",
			);
			if (!names.includes(release))
				throw new NeoError("NOT_FOUND", "That release is not installed");
			if (release === active)
				throw new NeoError("CONFLICT", "That release is the one running");
			if (restoreDatabase) {
				const copy = await lstat(
					join(deps.backupsDir, dbCopyName(release)),
				).catch(() => null);
				if (!copy?.isFile() || copy.uid !== (await neoUid()))
					throw new NeoError(
						"NOT_FOUND",
						"There is no database copy for that release",
					);
			}
			const script = await checkScript("rollback.sh");
			const runId = await begin("rollback", release);
			try {
				await startUnit(`neod rollback to ${release}`, [
					script,
					runId,
					release,
					restoreDatabase ? "with-db" : "no-db",
				]);
			} catch (error) {
				return failStart(runId, "rollback", release, error);
			}
			return { runId };
		});
	}

	return {
		ops: {
			"neo.update.stage": stage,
			"neo.update.apply": apply,
			"neo.update.rollback": rollback,
		} satisfies Partial<Handlers>,
		unitNames: [],
	};
}

async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
	let done = 0;
	while (done < buffer.length) {
		const { bytesWritten } = await handle.write(
			buffer,
			done,
			buffer.length - done,
		);
		done += bytesWritten;
	}
}

import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
	chmod,
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { join } from "node:path";
import {
	candidateVerdict,
	dbCopyName,
	highestAfter,
	manifestName,
	NEO_RELEASE,
	NEO_UPDATE,
	NEO_UPDATE_PATHS,
	NeoError,
	NeoHighestFile,
	type NeoKeptBuild,
	type NeoReleaseManifest,
	type NeoRunKind,
	type NeoRunStatusFile,
	NeoStagedFile,
	type ReleaseArch,
	ReleaseVersion,
	releaseArchOf,
	signatureName,
	tarballName,
} from "@neo/shared";
import { extractTarGz } from "../updates/extract.js";
import { journalCount, scanRelease } from "../updates/release.js";
import {
	releaseCheckMessage,
	verifyRelease,
} from "../updates/release-check.js";
import {
	type KeySource,
	loadReleaseKeys,
	SignatureError,
} from "../updates/signature.js";
import { idOf } from "./firmware.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import { openConfined, procResolveFd, type ResolveFd } from "./paths.js";

// neo's self-update, root side. Four operations, none of which takes a path or a command from the caller:
//
//   neo.update.stage {}        The files neo wrote are at fixed names in `/var/lib/neo/updates`: `pending.tar.gz`,
//                              `pending.manifest.json` and `pending.manifest.json.minisig2`. Each is opened through a handle (a
//                              regular file, owned by neo, nobody else may write it). The order is the point (spec 3.7 "Root
//                              check"): (1) the manifest and signature are read into memory; (2) the signature is checked against
//                              the keys root owns (the release's own folder, the nightly folder, the dev target's folder), with the
//                              key's scope, the trusted comment and the manifest's strict shape (`verifyRelease`); (3) the build's
//                              arch, version and migrations are held against the running release, which root reads itself from
//                              `/opt/neo/current`, and against `highest.json`; (4) there is room on the disk; (5) the tarball is
//                              copied into a root-owned folder while it is hashed, and its size and hash must equal the manifest's
//                              (no tar header is read before this); (6) every header is checked and the tree is unpacked; (7) the
//                              unpacked `VERSION`, journal and architecture must say what the manifest says; (8) `staged.json` is
//                              written. There is no other mode: no unsigned build, no hash given by the caller.
//   neo.update.apply {}        Checks that `staged` and `staged.json` are what `stage` left (root-owned, not writable by others, the
//                              installer is a regular file of root's) and starts the transient unit `neo-update` with the fixed
//                              command `/usr/local/lib/neo/update/run.sh <run id>`. The run id is made here.
//   neo.update.rollback        Starts the same unit with `rollback.sh <run id> <release> <with-db|no-db>`; `release` must be
//                              a folder of `/opt/neo/releases` other than the active one, and the database copy a regular
//                              file `pre-update-<release>.db` in neo's backup folder.
//   neo.update.kept {}         Read only: the signed builds of the last installed releases (`/var/lib/neo-update/kept/`), which
//                              the second box's updater reads to send them on.
//
// The installer then runs as root in a systemd unit of its own, outside this helper's sandbox and outside neo.service, so it
// survives the restart of neo. That is root code execution of whatever release a trusted key signed. What the checks above bound
// is who may ask for it: nobody who does not hold a key this host trusts, not neo, not the owner's session.

export interface NeoUpdateDeps {
	/** neo-owned: where the finished download `pending.*` lies. */
	uploadsDir: string;
	/** neo-owned: the copies of the database. */
	backupsDir: string;
	/** root-owned: the copy of the release, `staged/`, `staged.json`, `status.json`, `install.log`. */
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
	/** The folders the release keys are read from, with the scope each folder gives. Read on every `stage`, nothing cached. */
	keySources: readonly KeySource[];
	/** `/var/lib/neo-update/highest.json`: the highest version ever installed through this helper. */
	highestFile: string;
	/** `/var/lib/neo-update/staged.json`. */
	stagedInfoFile: string;
	/** `/var/lib/neo-update/staged-files`: the root copy of the tarball, the manifest and the signature that were verified. */
	stagedFilesDir: string;
	/** `/var/lib/neo-update/kept`. */
	keptDir: string;
	/** Free space of the file system of a path (a seam for tests). */
	statfs: (path: string) => Promise<{ bavail: number; bsize: number }>;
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
	keySources: [
		{ dir: NEO_UPDATE_PATHS.keys, scope: "any" },
		{ dir: join(NEO_UPDATE_PATHS.keys, "nightly"), scope: "nightly" },
		// Exists on the dev target only; a missing folder is empty.
		{ dir: NEO_UPDATE_PATHS.hostKeys, scope: "any" },
	],
	highestFile: NEO_UPDATE_PATHS.highest,
	stagedInfoFile: NEO_UPDATE_PATHS.stagedInfo,
	stagedFilesDir: NEO_UPDATE_PATHS.stagedFiles,
	keptDir: NEO_UPDATE_PATHS.kept,
	statfs,
});

const PENDING_TARBALL = { name: "pending", suffix: ".tar.gz" } as const;
const PENDING_MANIFEST = { name: "pending.manifest", suffix: ".json" } as const;
const PENDING_SIGNATURE = {
	name: "pending.manifest.json",
	suffix: ".minisig2",
} as const;
const COPY = "release.tar.gz";
const STAGED = "staged";
const STATUS = "status.json";
const LOG = "install.log";
const UNIT = NEO_UPDATE_PATHS.unit;
/** Room kept free beyond what the build needs. */
const SPACE_MARGIN = 128 * 1024 * 1024;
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

const refusal = (message: string): NeoError => new NeoError("INVALID", message);

/** What a refused version says, in the owner's words. */
function verdictMessage(
	verdict: "lower" | "below-highest" | "min-from" | "migrations",
	minFrom: string,
): string {
	switch (verdict) {
		case "lower":
			return "This build is not newer than the release that is running";
		case "below-highest":
			return "This build is older than one that was installed on this host before";
		case "min-from":
			return `This build can only be installed over ${minFrom} or newer: update to that first`;
		case "migrations":
			return "This build has fewer database migrations than the running one";
	}
}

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

	async function writeRootFile(
		path: string,
		data: string | Uint8Array,
		mode: number,
	): Promise<void> {
		const tmp = join(deps.rootDir, `.${randomBytes(6).toString("hex")}.tmp`);
		const handle = await open(
			tmp,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			mode,
		);
		try {
			await handle.writeFile(data);
			await handle.chmod(mode);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmp, path);
	}

	async function writeStatus(status: NeoRunStatusFile): Promise<void> {
		await writeRootFile(at(STATUS), `${JSON.stringify(status)}\n`, 0o644);
	}

	async function neoUid(): Promise<number> {
		const id = idOf(await readFile(deps.passwd, "utf8"), deps.neoUser);
		if (id === null)
			throw new NeoError("UNAVAILABLE", "The neo user was not found");
		return id;
	}

	/**
	 * True while the update unit is up in any sense: `is-active` exits 0 only for `active`, so a unit that was just started with
	 * `--no-block` (`activating`) or is stopping (`deactivating`) is read from the state it prints.
	 */
	async function unitActive(): Promise<boolean> {
		const out = await deps.run({
			file: deps.systemctl,
			args: ["--no-pager", "--no-ask-password", "is-active", `${UNIT}.service`],
			timeoutMs: 15_000,
			maxOutputBytes: 1024,
			label: "systemctl",
		});
		if (out.code === 0) return true;
		return ["activating", "deactivating", "reloading", "refreshing"].includes(
			out.stdout.trim(),
		);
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

	/** A root-owned thing of the given kind that nobody else can write. */
	async function mustBeRoots(
		path: string,
		kind: "dir" | "file",
		missing = "There is no staged release",
	): Promise<void> {
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(path);
		} catch {
			throw new NeoError("NOT_FOUND", missing);
		}
		const typeOk = kind === "dir" ? info.isDirectory() : info.isFile();
		if (!typeOk || info.uid !== deps.rootUid || !closed(info.mode))
			throw new NeoError("INVALID", "The staged release is not intact");
	}

	/** What a staged tree must look like before anything runs it. */
	async function checkStaged(): Promise<string> {
		const root = at(STAGED);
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

	async function begin(
		kind: NeoRunKind,
		version: string,
		extra: Partial<NeoRunStatusFile> = {},
	): Promise<string> {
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
			...extra,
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

	// ---- stage ----

	/**
	 * Opens one of neo's files and reads it whole into memory: a regular file directly in the folder, neo's, nobody else can
	 * write it, not larger than `cap`. What is returned is a copy: whatever neo does to the file afterwards changes nothing.
	 */
	async function readNeoFile(
		file: { name: string; suffix: string },
		owner: number,
		cap: number,
		what: string,
	): Promise<Buffer> {
		let handle: FileHandle;
		try {
			({ handle } = await openConfined(
				deps.uploadsDir,
				file.name,
				file.suffix,
				deps.resolveFd,
			));
		} catch (error) {
			if (error instanceof NeoError && error.code === "NOT_FOUND")
				throw new NeoError("NOT_FOUND", `The ${what} is missing`);
			throw refusal(`The ${what} is not a plain file`);
		}
		try {
			const info = await handle.stat();
			if (info.uid !== owner || !closed(info.mode))
				throw refusal(`The ${what} is not neod's`);
			if (info.size < 1 || info.size > cap)
				throw refusal(`The ${what} has an unexpected size`);
			const out = Buffer.alloc(info.size);
			let done = 0;
			while (done < out.length) {
				const { bytesRead } = await handle.read(
					out,
					done,
					out.length - done,
					done,
				);
				if (bytesRead === 0) break;
				done += bytesRead;
			}
			// A file that changed under the read is not what was checked.
			const extra = await handle.read(Buffer.alloc(1), 0, 1, done);
			if (done !== out.length || extra.bytesRead !== 0)
				throw refusal(`The ${what} changed while it was read`);
			return out;
		} finally {
			await handle.close().catch(() => {});
		}
	}

	async function readRunning(): Promise<{
		version: string;
		migrations: number;
	}> {
		try {
			const version = (
				await readFile(join(deps.currentLink, "VERSION"), "utf8")
			).replace(/\n$/, "");
			if (!ReleaseVersion.safeParse(version).success) throw new Error("form");
			const migrations = journalCount(
				await readFile(
					join(deps.currentLink, "app", "drizzle", "meta", "_journal.json"),
					"utf8",
				),
			);
			return { version, migrations };
		} catch {
			throw new NeoError(
				"UNAVAILABLE",
				"The release that is running could not be read",
			);
		}
	}

	async function readHighest(): Promise<string | null> {
		let text: string;
		try {
			text = await readFile(deps.highestFile, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw new NeoError("UNAVAILABLE", "highest.json could not be read");
		}
		try {
			if (text.length > 1024) throw new Error("size");
			return NeoHighestFile.parse(JSON.parse(text)).version;
		} catch {
			// Fail closed: a damaged record of what was installed before is not "nothing was installed".
			throw new NeoError("UNAVAILABLE", "highest.json is not intact");
		}
	}

	/** Free space for the copy and the unpacked tree, on root's file system and on the one the release is installed to. */
	async function checkSpace(manifest: NeoReleaseManifest): Promise<void> {
		const free = async (path: string): Promise<number> => {
			const s = await deps.statfs(path);
			return s.bavail * s.bsize;
		};
		const same =
			(await stat(deps.rootDir).then((s) => s.dev)) ===
			(await stat(deps.releasesDir)
				.then((s) => s.dev)
				.catch(() => -1));
		const rootNeed =
			manifest.size +
			manifest.unpackedBytes +
			(same ? manifest.unpackedBytes : 0) +
			SPACE_MARGIN;
		if ((await free(deps.rootDir)) < rootNeed)
			throw new NeoError(
				"CONFLICT",
				`Not enough free disk space: about ${Math.ceil(rootNeed / 1_048_576)} MiB are needed`,
			);
		if (!same) {
			const need = manifest.unpackedBytes + SPACE_MARGIN;
			if ((await free(deps.releasesDir)) < need)
				throw new NeoError(
					"CONFLICT",
					`Not enough free disk space for the release: about ${Math.ceil(need / 1_048_576)} MiB are needed`,
				);
		}
	}

	async function stage(_args: Record<string, never>) {
		return exclusive("staging", async () => {
			await checkRoot();
			if (await unitActive())
				throw new NeoError("CONFLICT", "An update is already running");
			const owner = await neoUid();
			const stagedPartial = at(`${STAGED}.partial`);
			const filesPartial = `${deps.stagedFilesDir}.partial`;
			const partial = at(`${COPY}.partial`);
			const cleanup = async () => {
				await rm(partial, { force: true });
				await rm(at(COPY), { force: true });
				await rm(stagedPartial, { recursive: true, force: true });
				await rm(filesPartial, { recursive: true, force: true });
			};
			// Whatever an earlier stage left is gone before anything new is read: a refused stage must not leave something that
			// `apply` could take (`staged.json` goes first).
			await rm(deps.stagedInfoFile, { force: true });
			await rm(at(STAGED), { recursive: true, force: true });
			await rm(deps.stagedFilesDir, { recursive: true, force: true });
			await cleanup();
			try {
				// (1) the small files, into memory
				const manifestBytes = await readNeoFile(
					PENDING_MANIFEST,
					owner,
					NEO_RELEASE.MANIFEST_MAX_BYTES,
					"manifest",
				);
				const signatureBytes = await readNeoFile(
					PENDING_SIGNATURE,
					owner,
					NEO_RELEASE.SIGNATURE_MAX_BYTES,
					"signature",
				);
				// (2) the signature, with the keys root owns
				let keys: Awaited<ReturnType<typeof loadReleaseKeys>>;
				try {
					keys = await loadReleaseKeys(deps.keySources, {
						rootUid: deps.rootUid,
					});
				} catch (error) {
					if (error instanceof SignatureError)
						throw new NeoError(
							"UNAVAILABLE",
							"Two key files on this host have the same key id",
						);
					throw error;
				}
				if (keys.length === 0)
					throw new NeoError("UNAVAILABLE", "This host has no release key");
				let manifest: NeoReleaseManifest;
				let keyId: string;
				try {
					const verified = verifyRelease(manifestBytes, signatureBytes, keys);
					manifest = verified.manifest;
					keyId = verified.key.id;
				} catch (error) {
					const message = releaseCheckMessage(error);
					if (message !== null) throw refusal(message);
					throw error;
				}
				// (3) this host, this release, this history
				if (deps.hostArch === null)
					throw refusal("This host's architecture is not supported");
				if (manifest.arch !== deps.hostArch)
					throw refusal(
						`This release is built for ${manifest.arch}, this host is ${deps.hostArch}`,
					);
				const running = await readRunning();
				const highest = await readHighest();
				let verdict: ReturnType<typeof candidateVerdict>;
				try {
					verdict = candidateVerdict({
						running: running.version,
						runningMigrations: running.migrations,
						highest,
						candidate: manifest.version,
						minFrom: manifest.minFrom,
						migrations: manifest.migrations,
					});
				} catch {
					throw new NeoError(
						"UNAVAILABLE",
						"The release that is running has no version this check can compare",
					);
				}
				if (verdict !== "ok")
					throw refusal(verdictMessage(verdict, manifest.minFrom));
				// (4) room
				await checkSpace(manifest);
				// (5) the tarball: copied while hashed, size and hash must be the manifest's before a header is read
				const { handle } = await openConfined(
					deps.uploadsDir,
					PENDING_TARBALL.name,
					PENDING_TARBALL.suffix,
					deps.resolveFd,
				).catch((error: unknown) => {
					if (error instanceof NeoError && error.code === "NOT_FOUND")
						throw new NeoError("NOT_FOUND", "The tarball is missing");
					throw refusal("The tarball is not a plain file");
				});
				const copy = at(COPY);
				let copied = 0;
				let digest: string;
				try {
					const info = await handle.stat();
					if (info.uid !== owner || !closed(info.mode))
						throw refusal("The tarball is not neod's");
					if (info.size < 1 || info.size > deps.maxBytes)
						throw refusal("The tarball has an unexpected size");
					const hash = createHash("sha256");
					const out = await open(
						partial,
						constants.O_WRONLY |
							constants.O_CREAT |
							constants.O_EXCL |
							constants.O_NOFOLLOW,
						0o600,
					);
					try {
						const source = handle.createReadStream({
							autoClose: false,
							start: 0,
						});
						for await (const chunk of source) {
							const buffer = chunk as Buffer;
							copied += buffer.length;
							if (copied > deps.maxBytes || copied > manifest.size)
								throw refusal("The tarball is larger than its manifest says");
							hash.update(buffer);
							await writeAll(out, buffer);
						}
						await out.sync();
					} finally {
						await out.close();
					}
					digest = hash.digest("hex");
				} finally {
					await handle.close().catch(() => {});
				}
				if (copied !== manifest.size)
					throw refusal("The tarball does not have the size its manifest says");
				if (digest !== manifest.sha256)
					throw refusal("The tarball does not match its manifest");
				await rename(partial, copy);
				// (6) every header, then the unpacking
				const scan = await scanRelease(createReadStream(copy));
				// (7) the archive says what the manifest says
				if (scan.version !== manifest.version)
					throw refusal("The version inside the tarball is not the manifest's");
				if (scan.arch !== manifest.arch)
					throw refusal(
						"The architecture inside the tarball is not the manifest's",
					);
				if (scan.migrations !== manifest.migrations)
					throw refusal(
						"The number of migrations inside the tarball is not the manifest's",
					);
				if (scan.unpackedBytes > manifest.unpackedBytes)
					throw refusal("The tarball unpacks to more than its manifest says");
				await mkdir(stagedPartial, { mode: 0o700 });
				const done = await extractTarGz(createReadStream(copy), stagedPartial);
				if (done.entries !== scan.entries)
					throw new NeoError(
						"INTERNAL",
						"The unpacked release does not match its scan",
					);
				// The three signed files, byte for byte what was verified, wait for the run to move them to `kept/`.
				await mkdir(filesPartial, { mode: 0o700 });
				const keptTarball = join(
					filesPartial,
					tarballName(manifest.version, manifest.arch),
				);
				await rename(copy, keptTarball);
				await chmod(keptTarball, 0o644);
				await writeBytes(
					join(filesPartial, manifestName(manifest.version, manifest.arch)),
					manifestBytes,
				);
				await writeBytes(
					join(filesPartial, signatureName(manifest.version, manifest.arch)),
					signatureBytes,
				);
				await rename(stagedPartial, at(STAGED));
				await rename(filesPartial, deps.stagedFilesDir);
				// (8) the record `apply` needs
				const info: NeoStagedFile = {
					channel: manifest.channel,
					version: manifest.version,
					keyId,
					manifestSha256: createHash("sha256")
						.update(manifestBytes)
						.digest("hex"),
					sha256: digest,
					highestAfter: highestAfter(highest, manifest.version),
					stagedAt: deps.now(),
				};
				await writeRootFile(
					deps.stagedInfoFile,
					`${JSON.stringify(info)}\n`,
					0o644,
				);
				return { ...scan, channel: manifest.channel, keyId };
			} catch (error) {
				await cleanup().catch(() => {});
				await rm(deps.stagedInfoFile, { force: true }).catch(() => {});
				await rm(at(STAGED), { recursive: true, force: true }).catch(() => {});
				await rm(deps.stagedFilesDir, { recursive: true, force: true }).catch(
					() => {},
				);
				throw error;
			}
		});
	}

	// ---- apply ----

	/** `staged.json`, written by `stage`: root's, nobody else can write it, and it names the version that is staged. */
	async function readStagedInfo(version: string): Promise<NeoStagedFile> {
		await mustBeRoots(
			deps.stagedInfoFile,
			"file",
			"There is no staged release",
		);
		let info: NeoStagedFile;
		try {
			const text = await readFile(deps.stagedInfoFile, "utf8");
			if (text.length > 4096) throw new Error("size");
			info = NeoStagedFile.parse(JSON.parse(text));
		} catch {
			throw new NeoError("INVALID", "The staged release is not intact");
		}
		if (info.version !== version)
			throw new NeoError(
				"INVALID",
				"The staged release is not the one that was checked",
			);
		return info;
	}

	async function apply(_args: Record<string, never>) {
		return exclusive("starting", async () => {
			await checkRoot();
			const version = await checkStaged();
			const info = await readStagedInfo(version);
			// The three signed files `run.sh` keeps are there too.
			await mustBeRoots(deps.stagedFilesDir, "dir");
			const running = await readRunning();
			const toMigrations = journalCount(
				await readFile(
					join(at(STAGED), "neo", "app", "drizzle", "meta", "_journal.json"),
					"utf8",
				),
			);
			// The version rules again, against what runs and what was installed NOW: `stage` checked them at its own time, and a release
			// may have been installed by hand since (the documented recovery does not touch `highest.json`). `minFrom` is not read
			// again: it is the floor for the running release, and the rules that guard against a downgrade are the other three.
			const highest = await readHighest();
			let verdict: ReturnType<typeof candidateVerdict>;
			try {
				verdict = candidateVerdict({
					running: running.version,
					runningMigrations: running.migrations,
					highest,
					candidate: version,
					minFrom: "0.0.0",
					migrations: toMigrations,
				});
			} catch {
				throw new NeoError(
					"UNAVAILABLE",
					"The release that is running has no version this check can compare",
				);
			}
			if (verdict !== "ok") throw refusal(verdictMessage(verdict, "0.0.0"));
			const script = await checkScript("run.sh");
			const runId = await begin("update", version, {
				from: running.version,
				fromMigrations: running.migrations,
				toMigrations,
				channel: info.channel,
				keyId: info.keyId,
			});
			try {
				await startUnit(`neod update to ${version}`, [script, runId]);
			} catch (error) {
				return failStart(runId, "update", version, error);
			}
			return { runId };
		});
	}

	// ---- rollback ----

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
			const runId = await begin("rollback", release, { restoreDatabase });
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

	// ---- kept ----

	/**
	 * The signed builds `run.sh` kept after a run that passed: `kept/<version>/` with the root copy of the tarball, the manifest and
	 * its signature, all regular files of root's that nobody else can write. Read only; a folder that is not whole is left out.
	 */
	async function kept(_args: Record<string, never>): Promise<NeoKeptBuild[]> {
		const out: NeoKeptBuild[] = [];
		const folder = await lstat(deps.keptDir).catch(() => null);
		if (
			!folder?.isDirectory() ||
			folder.uid !== deps.rootUid ||
			!closed(folder.mode)
		)
			return out;
		for (const version of await readdir(deps.keptDir).catch(
			() => [] as string[],
		)) {
			if (!ReleaseVersion.safeParse(version).success) continue;
			const dir = join(deps.keptDir, version);
			const dirInfo = await lstat(dir).catch(() => null);
			if (
				!dirInfo?.isDirectory() ||
				dirInfo.uid !== deps.rootUid ||
				!closed(dirInfo.mode)
			)
				continue;
			for (const arch of ["amd64", "arm64"] as const) {
				const files = {
					tarball: tarballName(version, arch),
					manifest: manifestName(version, arch),
					signature: signatureName(version, arch),
				};
				const sizes: Partial<Record<keyof typeof files, number>> = {};
				let whole = true;
				for (const [kind, name] of Object.entries(files) as [
					keyof typeof files,
					string,
				][]) {
					const info = await lstat(join(dir, name)).catch(() => null);
					if (
						!info?.isFile() ||
						info.uid !== deps.rootUid ||
						!closed(info.mode)
					) {
						whole = false;
						break;
					}
					sizes[kind] = info.size;
				}
				if (whole)
					out.push({
						version,
						files,
						sizes: sizes as NeoKeptBuild["sizes"],
					});
			}
		}
		return out.slice(0, 8);
	}

	return {
		ops: {
			"neo.update.stage": stage,
			"neo.update.apply": apply,
			"neo.update.rollback": rollback,
			"neo.update.kept": kept,
		} satisfies Partial<Handlers>,
		unitNames: [],
	};
}

async function writeBytes(path: string, data: Uint8Array): Promise<void> {
	const handle = await open(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o644,
	);
	try {
		await handle.writeFile(data);
		await handle.chmod(0o644);
		await handle.sync();
	} finally {
		await handle.close();
	}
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

import { statSync } from "node:fs";
import {
	cp,
	mkdir,
	mkdtemp,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	describeRsyncFailure,
	type RemoteConn,
	RemoteError,
	type RemoteProject,
	type RemoteServerDriver,
	type RemoteStandalone,
} from "@neo/host";
import {
	ANONYMOUS_VOLUME,
	BackupItemId,
	DumpEngine,
	itemTag,
	type JobStep,
	NormalisedAbsolutePath,
	RemoteBackupPath,
	RetentionPolicy,
	ServerContainerConfig,
	ServerFoldersConfig,
	ServerId,
	ServerProjectConfig,
	ServiceName,
	serverInPlaceProblem,
	type VolumeMount,
	volumeWords,
} from "@neo/shared";
import { z } from "zod";
import { defineJob, type JobContext } from "../../jobs/service.js";
import { parseLsNodes, resticPattern } from "../browse/restic-json.js";
import { cleanUpItemSnapshots, runTag } from "../cleanup.js";
import {
	type BackupJobDeps,
	envBackupJobDeps,
	passwordOf,
} from "../docker/job-deps.js";
import {
	parseSummary,
	type ResticSetup,
	resticFailure,
	resticLabels,
	resticRun,
	resticSnapshot,
} from "../docker/restic.js";
import {
	DUMP_TIMEOUT_MS,
	type DumpDone,
	type DumpFailed,
	takeDumps,
} from "../dumps/dump.js";
import { loadDump } from "../dumps/load.js";
import {
	dumpFileName,
	dumpPath,
	dumpTag,
	STOPPED_TAG,
} from "../dumps/scripts.js";
import { withoutNested } from "../folders/paths.js";
import { ItemStore } from "../items/store.js";
import {
	freeBudget,
	roomProblem,
	snapshotBytes,
	spaceDepsOf,
} from "../space.js";
import { BackupKeys } from "./keys.js";
import {
	MANIFEST_FILE,
	MIRROR_MOUNT,
	NO_PROJECT_DIR_TAG,
	parseManifest,
	parsePlaces,
	rootOf,
	type ServerManifest,
	STAGE_MOUNT,
	snapshotPathOf,
	VOLUMES_FILE,
	type VolumePlaces,
} from "./manifest.js";
import {
	folderBytes,
	freshDir,
	mirrorDirOf,
	privateDir,
	pruneMirror,
	stageDirOf,
} from "./mirror.js";
import { problemNotes, readProblems } from "./rsync-problems.js";
import {
	bytesWords,
	cleanRemote,
	durationWords,
	rsyncLogger,
} from "./run-log.js";
import { databasesIn, databasesOfContainer } from "./service.js";
import { ServerStore } from "./store.js";
import { sshDumpTransport } from "./transport.js";
import {
	followContainer,
	type LiveUnit,
	liveUnit,
	readMemory,
	refreshUnit,
	samePlace,
	stableName,
	type UnitMemory,
	volumePath,
	writeMemory,
} from "./volumes.js";

// Backup and restore of other servers (B6). A backup is: connect, the "before" command, the database dumps (the databases run), stop
// the project, rsync into the mirror, start the project again whatever happened, a restic snapshot of the mirror and the staged
// dumps, retention, the "after" command. A restore fetches what it needs from the snapshot into a private folder and pushes it to the
// server with rsync, next to the original (as a copy) or in its place (the old content moved aside first).

const COMMAND_MS = 10 * 60_000;
const STAMP = /^[0-9]{8}-[0-9]{4}$/;
const PERCENT = /"percent_done":\s*([0-9.]+)/;

const Trigger = z.enum(["manual", "scheduled"]);

const CommonParams = {
	itemId: BackupItemId,
	runId: z.string().min(1).max(64),
	serverId: ServerId,
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	/** `/var/lib/neo/backups/mirror`: the mirrors and staged folders are below it. */
	mirrorRoot: NormalisedAbsolutePath,
};

const FoldersConfig = ServerFoldersConfig.extend({
	kind: z.literal("server-folders"),
});
const ProjectConfig = ServerProjectConfig.extend({
	kind: z.literal("server-project"),
});
const ContainerConfig = ServerContainerConfig.extend({
	kind: z.literal("server-container"),
});

export const ServerBackupParams = z.object({
	...CommonParams,
	retention: RetentionPolicy,
	/** The server's zone, for the clean-up. */
	zone: z.string().max(80).optional(),
	trigger: Trigger,
	config: z.discriminatedUnion("kind", [
		FoldersConfig,
		ProjectConfig,
		ContainerConfig,
	]),
});
export type ServerBackupParams = z.infer<typeof ServerBackupParams>;

export const ServerRestoreParams = z.object({
	...CommonParams,
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
	target: z.enum(["copy", "in-place"]),
	stamp: z.string().regex(STAMP),
	/** What is stopped meanwhile and what the steps call it: a compose project (jobs made before containers) or a container. */
	subject: z.enum(["project", "container"]).default("project"),
	/** A copy of a volume that neod cannot place on the server any more goes into this folder of the restore area. */
	restoreDir: NormalisedAbsolutePath.nullable().optional(),
	what: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("whole") }),
		z.strictObject({
			kind: z.literal("volume"),
			name: z.string().min(1).max(128),
		}),
		z.strictObject({ kind: z.literal("project-dir") }),
		z.strictObject({
			kind: z.literal("paths"),
			paths: z.array(RemoteBackupPath).min(1).max(500),
		}),
		z.strictObject({
			kind: z.literal("dump"),
			service: ServiceName,
			engine: DumpEngine,
			mode: z.enum(["file", "load"]),
			/** `file`: the folder of the restore area the dump is copied into (made by this job). */
			destDir: NormalisedAbsolutePath.nullable(),
		}),
	]),
});
export type ServerRestoreParams = z.infer<typeof ServerRestoreParams>;

/** What a server job needs besides the restic setup: the host's remote driver, the key and the server's row. */
function connect(
	ctx: { host: { remote?: RemoteServerDriver | undefined } },
	deps: BackupJobDeps,
	serverId: string,
): {
	remote: RemoteServerDriver;
	conn: RemoteConn;
	server: NonNullable<ReturnType<ServerStore["get"]>>;
} {
	const remote = ctx.host.remote;
	if (!remote) throw new Error("this host cannot back up other servers");
	const server = new ServerStore(deps.stack.db).get(serverId);
	if (!server) throw new Error("the server was removed");
	if (!server.hostKey)
		throw new Error("the host key of this server is not trusted");
	const keys = new BackupKeys(deps.stack.secrets);
	return {
		remote,
		server,
		conn: {
			address: server.address,
			port: server.port,
			user: server.user,
			hostKey: server.hostKey.key,
			privateKey: keys.privateKey(),
		},
	};
}

const setupOf = (
	ctx: { id: string; dir?: string; host: { docker: ResticSetup["docker"] } },
	deps: BackupJobDeps,
	p: { repoDir: string; image: string },
): ResticSetup => ({
	docker: ctx.host.docker,
	image: p.image,
	repoDir: p.repoDir,
	cacheDir: deps.cacheDir,
	scratchDir: ctx.dir ?? deps.stack.tmpDir ?? tmpdir(),
	password: passwordOf(deps),
	jobId: ctx.id,
});

/** `total_bytes_processed` of restic's backup summary. */
function parseProcessed(lines: string[]): number | null {
	for (const line of [...lines].reverse()) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		try {
			const j = JSON.parse(text) as Record<string, unknown>;
			if (j.message_type !== "summary") continue;
			return typeof j.total_bytes_processed === "number"
				? Math.round(j.total_bytes_processed)
				: null;
		} catch {}
	}
	return null;
}

/** What a failed ssh or rsync says, in one line. */
const said = (error: unknown): string =>
	error instanceof RemoteError || error instanceof Error
		? error.message
		: String(error);

/** What a run says when rsync ended with code 24: the backup is good, but it is not silent. */
const VANISHED_NOTE = "Some files changed or disappeared while being copied";

/** rsync's exit codes: 24 (files vanished while it ran) is not a failure; anything else but 0 is. */
function rsyncFailure(
	code: number | null,
	lines: readonly string[],
	elevate: boolean,
): string | null {
	if (code === 0 || code === 24) return null;
	if (code === null) return "it was stopped";
	return describeRsyncFailure(code, lines, { elevate });
}

/** A restore's push to the server: rsync's last words (the paths it names are the owner's own, the server only receives them). */
function rsyncPushFailure(code: number | null, tail: string[]): string | null {
	if (code === 0 || code === 24) return null;
	if (code === null) return "it was stopped";
	const last = tail
		.filter(
			(l) =>
				!/^(Number of|Total|Literal|Matched|File list|sent |total size)/.test(
					l,
				),
		)
		.slice(-2)
		.join("; ");
	const why =
		code === 23
			? "some files could not be written (the SSH user needs more rights on the server)"
			: `rsync stopped with code ${code}`;
	return last ? `${why}: ${cleanRemote(last)}` : why;
}

/**
 * How many snapshots `restic forget` kept and removed, from what it printed (`keep 3 snapshots:` / `remove 2 snapshots:`; the mock's
 * `removed 2 snapshots`). Kept is null when it did not say.
 */

/** `Total file size: 1,234,567 bytes` of `rsync --stats` (a dry run prints it too): the size of everything the copy covers. */
const TOTAL_SIZE = /^Total file size:\s*([0-9][0-9,.]*)/;
export function parseTotalSize(lines: readonly string[]): number | null {
	for (const line of lines) {
		const found = TOTAL_SIZE.exec(line.trim())?.[1];
		if (found) {
			const bytes = Number(found.replace(/[,.]/g, ""));
			if (Number.isSafeInteger(bytes)) return bytes;
		}
	}
	return null;
}

/**
 * Before a pull: how much more the mirror will hold, against the room on this host's disk. rsync works it out with a dry run (what
 * the excludes leave, as the server sees it); the mirror holds the earlier copy already, so only the growth is asked for. A server
 * that holds more than there is room for fails the backup here, before the project is stopped, and not by filling the disk that
 * also holds neo's database.
 */
async function assertRoomForCopy(
	ctx: BackupCtx,
	deps: BackupJobDeps,
	remote: RemoteServerDriver,
	conn: RemoteConn,
	p: ServerBackupParams,
	spec: { paths: string[]; excludes: string[]; elevate: boolean },
	mirror: string,
	/** Server paths the mirror still holds that this copy does not cover (volumes that were replaced or are gone). */
	beside: readonly string[] = [],
): Promise<number> {
	await privateDir(p.mirrorRoot, mirror);
	const tail: string[] = [];
	const counted = await remote.pull(
		conn,
		{ ...spec, dest: mirror, dryRun: true },
		{
			onLine: (line) => {
				tail.push(cleanRemote(line));
				if (tail.length > 200) tail.shift();
			},
			signal: ctx.signal,
		},
	);
	const failed = rsyncFailure(counted.code, tail, spec.elevate);
	// 23: some of the files could not be read; the copy itself says so (and the project is started again, the after command runs)
	if (failed && counted.code !== 23) throw new Error(failed);
	const total = parseTotalSize(tail);
	if (total === null) {
		if (failed) {
			ctx.log(`the size of the copy could not be worked out: ${failed}`);
			return 0;
		}
		throw new Error(
			"rsync did not say how big the copy is, so the room for it cannot be checked",
		);
	}
	let now = (await folderBytes(mirror)) ?? 0;
	// what is kept beside the copy is not what the copy is written over: it does not count as room for it
	for (const path of beside)
		now -= (await folderBytes(join(mirror, path))) ?? 0;
	const growth = Math.max(0, total - Math.max(0, now));
	const problem = await roomProblem(spaceDepsOf(deps), p.mirrorRoot, growth);
	if (problem)
		throw new Error(
			`${problem}. The copy of this server is kept on this host; make room, or back up less of it`,
		);
	return growth;
}

/**
 * The room the database dumps may use: what is free above the reserve, less what the pull will add to the mirror (the mirror and
 * the dumps' staging folder are on the same disk, and the dumps are taken first). Without this each of the two could use all of
 * the room and together fill the disk that holds neo's database (B6-m2).
 */
export async function dumpBudget(
	deps: BackupJobDeps,
	dir: string,
	pullGrowth: number,
): Promise<number> {
	return Math.max(0, (await freeBudget(spaceDepsOf(deps), dir)) - pullGrowth);
}

const GIVE_TO_NEO_SCRIPT =
	'find /out \\( -type b -o -type c -o -type p -o -type s \\) -delete; chmod -R u-s,g-s /out; chown -R -h -- "$1" /out; chmod -R u+rwX /out';

/** After a restic restore: root's files become neo's, also after a failure, so that they can be read and removed. */
async function giveToNeo(
	ctx: { id: string; host: { docker: ResticSetup["docker"] } },
	image: string,
	dir: string,
): Promise<void> {
	await ctx.host.docker
		.runOnce({
			image,
			entrypoint: "sh",
			args: [
				"-c",
				GIVE_TO_NEO_SCRIPT,
				"sh",
				`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
			],
			mounts: [{ source: dir, target: "/out", readOnly: false, type: "bind" }],
			network: "none",
			labels: resticLabels(ctx.id),
			onLine: () => {},
		})
		.catch(() => {});
}

// ---- backup ----

type BackupCtx = JobContext<ServerBackupParams>;

const labelsOf = (p: ServerBackupParams): string[] => {
	if (p.config.kind === "server-folders")
		return ["Connect", "Copy files", "Snapshot", "Retention"];
	const c = p.config;
	const what = c.kind === "server-container" ? "container" : "project";
	return [
		"Connect",
		...(c.commands.before ? ["Before command"] : []),
		...(c.dumps?.some((d) => d.enabled) ? ["Database dumps"] : []),
		...(c.stopDuringBackup ? [`Stop the ${what}`] : []),
		"Copy files",
		...(c.stopDuringBackup ? [`Start the ${what}`] : []),
		"Snapshot",
		"Retention",
		...(c.commands.after ? ["After command"] : []),
	];
};

/** A volume that is switched on and cannot be copied: its last copy stays. */
interface GoneVolume {
	name: string;
	path: string;
	words: string;
	why: string;
}

/**
 * The paths of a project's or container's item that are copied: its folder (a project's), bind mounts and volumes' mount points, as
 * the server shows them now. A volume that is not there is told in `gone`, and the rest is copied all the same.
 */
export function projectRoots(
	config: ServerProjectConfig | ServerContainerConfig,
	found: RemoteProject | RemoteStandalone,
	memory: UnitMemory,
): { roots: ServerManifest["roots"]; gone: GoneVolume[] } {
	const roots: ServerManifest["roots"] = [];
	const gone: GoneVolume[] = [];
	const add = (
		path: string,
		what: ServerManifest["roots"][number]["what"],
		name: string | null,
	) => {
		const checked = RemoteBackupPath.safeParse(path);
		if (!checked.success)
			throw new Error(
				`${path} cannot be backed up: ${checked.error.issues[0]?.message}`,
			);
		roots.push({ path: checked.data, what, name });
	};
	if ("projectDir" in config && config.projectDir?.enabled)
		add(config.projectDir.path, "project-dir", null);
	for (const bind of config.bindMounts)
		if (bind.enabled) add(bind.source, "bind", null);
	for (const volume of config.volumes) {
		if (!volume.enabled) continue;
		const there = found.volumes.find((v) => v.name === volume.name);
		if (there?.mountpoint) add(there.mountpoint, "volume", volume.name);
		else
			gone.push({
				name: volume.name,
				why: there
					? "Docker on the server does not say where it is"
					: "no container of the app has it now",
				path: volumePath(volume.name, memory, liveUnit(found)),
				words: volumeWords({
					name: volume.name,
					mounts: memory.volumes[volume.name]?.mounts,
				}),
			});
	}
	const keep = new Set(withoutNested(roots.map((r) => r.path)));
	return {
		roots: roots.filter(
			(r, i) =>
				keep.has(r.path) && roots.findIndex((x) => x.path === r.path) === i,
		),
		gone,
	};
}

/** What the run says about volumes that are not there; empty when all are. */
const goneSentence = (gone: readonly GoneVolume[]): string | null =>
	gone.length === 0
		? null
		: `Not copied: ${gone
				.map((v) => `${v.words} (${v.why})`)
				.join("; ")
				.slice(
					0,
					400,
				)}. Switch it off under What is included if it is meant to be gone`;

const within = (path: string, root: string): boolean =>
	path === root || path.startsWith(`${root}/`);

/**
 * What a backup took of what is switched on: everything that lies in a folder it copied and that the copy did not find gone. The
 * item reads "Incomplete" for anything switched on that is not in this list.
 */
function copiedParts(
	config: ServerProjectConfig | ServerContainerConfig,
	found: RemoteProject | RemoteStandalone,
	roots: ServerManifest["roots"],
	gone: readonly string[],
): string[] {
	const taken = (path: string) =>
		roots.some((r) => within(path, r.path)) &&
		!gone.some((g) => within(path, g));
	return [
		...config.volumes
			.filter((v) => {
				const at = found.volumes.find((x) => x.name === v.name)?.mountpoint;
				return v.enabled && at && taken(at);
			})
			.map((v) => v.name),
		...config.bindMounts
			.filter((b) => b.enabled && taken(b.source))
			.map((b) => b.source),
		...("projectDir" in config &&
		config.projectDir?.enabled &&
		taken(config.projectDir.path)
			? [config.projectDir.path]
			: []),
	];
}

/**
 * Stops or starts what an item covers: its compose project, or its one container (`docker stop` / `docker start` of that
 * container only). A container is reached by its stored name, which `RemoteContainerName` has checked.
 */
function power(
	remote: RemoteServerDriver,
	conn: RemoteConn,
	target: { project: string } | { container: string },
	action: "stop" | "start",
	sudo: boolean,
	signal: AbortSignal,
): Promise<void> {
	return "container" in target
		? remote.container(conn, { name: target.container, action, sudo }, signal)
		: remote.compose(conn, { project: target.project, action, sudo }, signal);
}

/**
 * Whether a container is known to be stopped right now (so that neo leaves it stopped). A container that is not listed or a server
 * that does not answer is not "known to be stopped": the stop then runs as before and says what is wrong.
 */
async function containerStopped(
	remote: RemoteServerDriver,
	conn: RemoteConn,
	name: string,
	sudo: boolean,
	signal: AbortSignal,
): Promise<boolean> {
	const all = await remote.standalone(conn, sudo, signal).catch(() => []);
	return all.some((c) => c.name === name && !c.running);
}

/** Writes what a dump run found into the item's configuration (when it was taken, how big, why it failed). */
function recordDumps(
	db: BackupJobDeps["stack"]["db"],
	itemId: string,
	now: number,
	done: DumpDone[],
	failed: DumpFailed[],
): void {
	const store = new ItemStore(db);
	const row = store.get(itemId);
	if (!row) return;
	const config = row.config as { dumps?: Record<string, unknown>[] };
	if (!Array.isArray(config.dumps)) return;
	const dumps = config.dumps.map((d) => {
		const ok = done.find((x) => x.service === d.service);
		if (ok) return { ...d, lastAt: now, lastBytes: ok.bytes, lastError: null };
		const bad = failed.find((x) => x.service === d.service);
		return bad ? { ...d, lastError: bad.message.slice(0, 500) } : d;
	});
	store.update(itemId, { config: { ...config, dumps } }, now);
}

/**
 * Backs up one item of a server. The mirror is `<mirrorRoot>/<item>`; the dumps and the manifest are staged in
 * `<mirrorRoot>/<item>.stage` and are in the snapshot below `/dumps`.
 */
export function createServerBackupJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "server.backup",
		params: ServerBackupParams,
		steps: (p) => labelsOf(p),
		target: (p) => p.itemId,
		async run(ctx: BackupCtx) {
			const p = ctx.params;
			const deps = getDeps();
			const labels = labelsOf(p);
			const at = (label: string) => labels.indexOf(label);
			const log = (line: string) => ctx.log(line);
			const clock = () => deps.stack.clock();
			// every step says when it starts and how long it took, so that the log of a run reads as its story
			const stepStarted = new Map<number, number>();
			const step = (index: number, state: JobStep["state"]) => {
				ctx.step(index, state);
				const label = labels[index] ?? "Step";
				if (state === "running") {
					stepStarted.set(index, clock());
					log(`${label}: started`);
				} else if (state === "done" || state === "failed") {
					const from = stepStarted.get(index);
					const took = from === undefined ? "" : durationWords(clock() - from);
					log(
						state === "done"
							? `${label}: done${took ? ` in ${took}` : ""}`
							: `${label}: failed${took ? ` after ${took}` : ""}`,
					);
				}
			};
			const mirror = mirrorDirOf(p.mirrorRoot, p.itemId);
			const stage = stageDirOf(p.mirrorRoot, p.itemId);
			// a compose project or a container Compose did not start: both have volumes, binds, commands, dumps and may be stopped
			let project = p.config.kind === "server-folders" ? null : p.config;
			/** What this run changed in the item by itself (the run's note says it). */
			let changes: string[] = [];
			let containerName =
				p.config.kind === "server-container" ? p.config.container : null;
			const what = containerName !== null ? "container" : "project";
			const stopLabel = `Stop the ${what}`;
			const startLabel = `Start the ${what}`;

			step(at("Connect"), "running");
			ctx.progress(null, "Connect");
			ctx.log(`${p.trigger} backup of ${p.itemId}`);
			const { remote, conn } = connect(ctx, deps, p.serverId);
			const facts = await remote.test(conn, ctx.signal).catch((error) => {
				throw new Error(`The server cannot be reached: ${said(error)}`);
			});
			const rights = facts.rights;
			if (!rights.rsync)
				throw new Error(
					"rsync is not installed on the server; neod needs it to copy files",
				);
			// as root, or through sudo when the user may: the files are read whatever their owner (and the owners are kept)
			const elevate = !rights.root && rights.sudo;
			const dockerSudo = rights.dockerSudo;
			log(
				`the SSH user ${rights.root ? "is root" : rights.sudo ? "may use sudo (rsync reads as root)" : "has no root and no sudo (rsync reads as that user)"}`,
			);
			let found: RemoteProject | undefined;
			let foundContainer: RemoteStandalone | undefined;
			if (project) {
				if (!rights.docker)
					throw new Error(
						"The SSH user cannot use docker on the server (add it to the docker group, or allow passwordless sudo)",
					);
				const stops = project.stopDuringBackup;
				const needsRoot = (volumes: readonly { enabled: boolean }[]) => {
					if (
						!rights.root &&
						!rights.sudo &&
						(volumes.some((v) => v.enabled) || stops)
					)
						throw new Error(
							`Volumes and stopping the ${what} need root or passwordless sudo on the server (see the connection test)`,
						);
				};
				needsRoot(project.volumes);
				if (containerName !== null) {
					const all = await remote.standalone(conn, dockerSudo, ctx.signal);
					const followed = followContainer(all, containerName);
					foundContainer = followed.found;
					if (followed.ambiguous > 0)
						throw new Error(
							`${followed.ambiguous} containers of this app are on the server (it is being deployed), so neod cannot tell which to back up; the next backup tries again`,
						);
					if (!foundContainer)
						throw new Error(
							`The container ${containerName} was not found on the server (it was renamed or removed)`,
						);
				} else if ("project" in project) {
					const name = project.project;
					const all = await remote.projects(conn, dockerSudo, ctx.signal);
					found = all.find((x) => x.project === name);
					if (!found)
						throw new Error(
							`The compose project ${name} was not found on the server`,
						);
				}
				// docker would not inspect it: its volumes and binds are unknown, and a copy without them must not pass as a backup
				const unread = foundContainer?.partial
					? [foundContainer.name]
					: (found?.containers
							.filter((c) => c.partial)
							.map((c) => c.name ?? c.id.slice(0, 12)) ?? []);
				if (unread.length > 0)
					throw new Error(
						`Docker on the server could not read ${unread.join(", ")} in full, so what to copy is not known (look at it with docker inspect on the server)`,
					);
				// names that changed with a redeploy are followed, and what the app got since is added, before anything is copied
				const seen = foundContainer ?? found;
				const refreshed = seen
					? refreshUnit(deps.stack.db, p.itemId, seen, clock())
					: null;
				if (refreshed) {
					const { volumes, bindMounts, dumps, container } = refreshed.config;
					project = {
						...project,
						volumes,
						bindMounts,
						...(dumps !== undefined ? { dumps } : {}),
						...(container !== undefined ? { container } : {}),
					};
					if (container !== undefined) containerName = container;
					// with what a scan saw since the last run
					changes = refreshed.memory.untold;
					for (const line of changes) log(cleanRemote(line));
					needsRoot(volumes);
				}
			}
			const learned = project ? readMemory(deps.stack.db, p.itemId) : undefined;
			const unit = foundContainer ?? found;
			const planned =
				p.config.kind === "server-folders"
					? {
							roots: withoutNested(p.config.paths).map((path) => ({
								path: RemoteBackupPath.parse(path),
								what: "folder" as const,
								name: null,
							})),
							gone: [] as GoneVolume[],
						}
					: projectRoots(
							project as ServerProjectConfig | ServerContainerConfig,
							unit as RemoteProject | RemoteStandalone,
							learned as UnitMemory,
						);
			const roots: ServerManifest["roots"] = planned.roots;
			const goneVolumes = goneSentence(planned.gone);
			if (goneVolumes) log(cleanRemote(goneVolumes));
			if (roots.length === 0)
				throw new Error(
					`There is nothing to copy: no folder, volume or bind mount that is switched on is there${goneVolumes ? `. ${goneVolumes}` : ""}`,
				);
			// the last copy of what is gone stays in the mirror and in the backups, as long as it is switched on
			const kept: GoneVolume[] = [];
			for (const volume of planned.gone)
				if (await stat(join(mirror, volume.path)).catch(() => null))
					kept.push(volume);
			// replaced volumes: their copy stays until a backup of the new state is in the repository. A path that is in, or holds,
			// something this run copies is not such a copy: it is neither left out nor removed
			const current = [...roots, ...kept].map((r) => r.path);
			const retired = (learned?.retired ?? []).filter(
				(path) => !current.some((c) => within(path, c) || within(c, path)),
			);
			const beside = [...kept.map((v) => v.path), ...retired];
			log(
				`copying ${roots.length === 1 ? "1 path" : `${roots.length} paths`}: ${roots
					.map((r) =>
						r.what === "volume" && r.name
							? `${cleanRemote(r.path)} (volume ${cleanRemote(r.name)})`
							: cleanRemote(r.path),
					)
					.join(", ")
					.slice(0, 1000)}`,
			);
			step(at("Connect"), "done");

			const setup = setupOf(ctx, deps, p);
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal: ctx.signal,
			});
			if (probe.code !== 0)
				throw new Error(resticFailure(probe.lines, probe.code));
			ctx.progress(null, "Check the room");
			const pullGrowth = await assertRoomForCopy(
				ctx,
				deps,
				remote,
				conn,
				p,
				{
					paths: roots.map((r) => r.path),
					excludes: p.config.kind === "server-folders" ? p.config.excludes : [],
					elevate,
				},
				mirror,
				beside,
			);
			log(
				`room check: the copy adds about ${bytesWords(pullGrowth)} to the mirror on this host`,
			);

			const commandSignal = () =>
				AbortSignal.any([ctx.signal, AbortSignal.timeout(COMMAND_MS)]);
			const runCommand = async (
				line: string,
				what: string,
			): Promise<string | null> => {
				log(`${what} command`);
				try {
					const done = await remote.command(conn, line, commandSignal());
					if (done.code === 0) return null;
					if (done.code === null)
						return `The ${what} command was stopped (it may run for 10 minutes at most)`;
					return `The ${what} command failed with code ${done.code}${done.output ? `: ${done.output.split("\n").slice(-2).join("; ").slice(0, 300)}` : ""}`;
				} catch (error) {
					return `The ${what} command could not run: ${said(error)}`;
				}
			};
			let afterRan = false;
			const runAfter = async (): Promise<string | null> => {
				const line = project?.commands.after;
				if (!line || afterRan) return null;
				afterRan = true;
				step(at("After command"), "running");
				ctx.progress(null, "After command");
				const failed = await runCommand(line, "after");
				step(at("After command"), failed ? "failed" : "done");
				return failed;
			};

			let stopped = false;
			let beforeStarted = false;
			try {
				// ---- before ----
				if (project?.commands.before) {
					beforeStarted = true;
					step(at("Before command"), "running");
					ctx.progress(null, "Before command");
					const failed = await runCommand(project.commands.before, "before");
					if (failed) {
						step(at("Before command"), "failed");
						throw new Error(`${failed}; the backup was skipped`);
					}
					step(at("Before command"), "done");
				}

				// ---- dumps: the databases run ----
				await freshDir(p.mirrorRoot, stage);
				let dumped: DumpDone[] = [];
				const dumpFailed: DumpFailed[] = [];
				if (project && at("Database dumps") >= 0) {
					step(at("Database dumps"), "running");
					ctx.progress(null, "Database dumps");
					const targets: {
						service: string;
						container: string;
						engine: z.infer<typeof DumpEngine>;
					}[] = [];
					const detected = foundContainer
						? databasesOfContainer(foundContainer)
						: found
							? databasesIn(found)
							: [];
					for (const wanted of (project.dumps ?? []).filter((d) => d.enabled)) {
						// a service Coolify names after the deployment is the same one under its new name
						const db = detected.find(
							(d) => stableName(d.service) === stableName(wanted.service),
						);
						if (!db?.container)
							dumpFailed.push({
								service: wanted.service,
								message: `The dump of ${wanted.service} failed: ${wanted.service} has no running container`,
							});
						else
							targets.push({
								service: wanted.service,
								container: db.container,
								engine: db.engine,
							});
					}
					const taken = await takeDumps(
						sshDumpTransport(remote, conn, dockerSudo),
						targets,
						stage,
						ctx.signal,
						log,
						{
							budget: await dumpBudget(deps, stage, pullGrowth),
							timeoutMs: DUMP_TIMEOUT_MS,
							clock,
						},
					);
					dumped = taken.done;
					dumpFailed.push(...taken.failed);
					step(at("Database dumps"), dumpFailed.length > 0 ? "failed" : "done");
				}

				// ---- stop, copy, start ----
				await privateDir(p.mirrorRoot, mirror);
				await pruneMirror(mirror, [...roots.map((r) => r.path), ...beside]);
				let copyError: unknown = null;
				// rsync code 24 (files vanished during the copy) or a bind mount that is gone is a good backup, but the run says so
				let vanished: string | null = null;
				let gone: string[] = [];
				/** Files rsync could not read or verify (the run says so as a warning on the run, on Home and in its note). */
				let warnings = 0;
				try {
					if (project?.stopDuringBackup) {
						step(at(stopLabel), "running");
						ctx.progress(null, stopLabel);
						if (foundContainer && !foundContainer.running)
							// the owner had stopped it: it is not stopped again, and it must not be started afterwards
							log(
								`The container ${foundContainer.name} is not running; it is left stopped`,
							);
						else {
							// recorded before the call: a stop that fails half way is still undone below
							stopped = true;
							await power(
								remote,
								conn,
								project,
								"stop",
								dockerSudo,
								ctx.signal,
							);
						}
						step(at(stopLabel), "done");
					}
					step(at("Copy files"), "running");
					ctx.progress(0, "Copy files");
					const rsyncLog = rsyncLogger({
						clock,
						log,
						progress: (percent) => ctx.progress(percent, "Copy files"),
					});
					const pulled = await remote.pull(
						conn,
						{
							paths: roots.map((r) => r.path),
							excludes:
								p.config.kind === "server-folders" ? p.config.excludes : [],
							dest: mirror,
							elevate,
						},
						{
							onLine: rsyncLog.onLine,
							signal: ctx.signal,
						},
					);
					log(`rsync ended with code ${pulled.code ?? "none (stopped)"}`);
					// what rsync may leave out and the run is still a backup (see `readProblems`); anything else fails it
					const problems = readProblems(
						pulled.code,
						rsyncLog.lines(),
						roots,
						// a complaint about a folder the mirror holds means a whole subtree is missing
						(path) => {
							try {
								return statSync(join(mirror, path)).isDirectory();
							} catch {
								return false;
							}
						},
					);
					gone = problems?.gone ?? [];
					const failure = problems
						? null
						: rsyncFailure(pulled.code, rsyncLog.lines(), elevate);
					if (failure) {
						step(at("Copy files"), "failed");
						throw new Error(failure);
					}
					if (pulled.code === 24) {
						vanished = VANISHED_NOTE;
						log(vanished);
					}
					if (problems) {
						const notes = problemNotes(problems);
						vanished = notes.join("; ");
						for (const note of notes) log(note);
						warnings = new Set([...problems.skipped, ...problems.kept]).size;
					}
					step(at("Copy files"), "done");
				} catch (error) {
					copyError = error;
				}
				// the project runs again, whatever happened; a start that fails is told, with the reason the backup failed if there was one
				let startError: string | null = null;
				if (stopped && project) {
					step(at(startLabel), "running");
					try {
						await power(
							remote,
							conn,
							project,
							"start",
							dockerSudo,
							new AbortController().signal,
						);
						step(at(startLabel), "done");
					} catch (error) {
						step(at(startLabel), "failed");
						startError = `the ${what} did not start again: ${said(error)}`;
					}
				} else if (project?.stopDuringBackup) {
					// it was not running, so there is nothing to start again
					step(at(startLabel), "done");
				}
				if (copyError)
					throw startError && copyError instanceof Error
						? new Error(`${copyError.message}; ${startError}`)
						: copyError;
				if (startError) throw new Error(startError);

				// ---- snapshot ----
				step(at("Snapshot"), "running");
				ctx.progress(0, "Snapshot");
				// a gone bind mount stays in the snapshot only while the mirror still holds its last copy
				const absent = new Set<string>();
				for (const path of gone)
					await stat(join(mirror, path)).catch(() => absent.add(path));
				const held: ServerManifest["roots"] = [
					...roots.filter((r) => !absent.has(r.path)),
					// a volume that is gone keeps its last copy in the backups, as a bind mount that is gone does
					...kept.map((v) => ({
						path: v.path,
						what: "volume" as const,
						name: v.name,
					})),
				];
				const manifest: ServerManifest = {
					v: 1,
					kind: p.config.kind,
					project: project && "project" in project ? project.project : null,
					// only a container snapshot has the key: the release before containers reads a manifest strictly
					...(containerName !== null ? { container: containerName } : {}),
					roots: held,
					stopped: project?.stopDuringBackup === true,
				};
				await writeFile(join(stage, MANIFEST_FILE), JSON.stringify(manifest), {
					mode: 0o600,
				});
				// where each volume of this backup was, for a restore after its name has changed
				const places = placesFile(held, learned);
				if (places)
					await writeFile(join(stage, VOLUMES_FILE), places, { mode: 0o600 });
				// replaced volumes' old copies are still in the mirror: they are not part of this backup
				const leftOut: string[] = [];
				for (const path of retired)
					if (await stat(join(mirror, path)).catch(() => null))
						leftOut.push(`--exclude=${resticPattern(snapshotPathOf(path))}`);
				const out = await resticRun(
					setup,
					[
						"backup",
						"--host",
						"neo",
						"--tag",
						"neo",
						"--tag",
						itemTag(p.itemId),
						"--tag",
						runTag(p.runId),
						...dumped.flatMap((d) => ["--tag", dumpTag(d.service)]),
						...(manifest.stopped ? ["--tag", STOPPED_TAG] : []),
						// the restore sheet must not offer a project folder that the snapshot does not hold (Coolify's gone deployment folder)
						...(manifest.kind === "server-project" &&
						!manifest.roots.some((r) => r.what === "project-dir")
							? ["--tag", NO_PROJECT_DIR_TAG]
							: []),
						...leftOut,
						MIRROR_MOUNT,
						STAGE_MOUNT,
					],
					{
						json: true,
						signal: ctx.signal,
						mounts: [
							{
								source: mirror,
								target: MIRROR_MOUNT,
								readOnly: true,
								type: "bind" as const,
							},
							{
								source: stage,
								target: STAGE_MOUNT,
								readOnly: true,
								type: "bind" as const,
							},
						],
						onLine: (line) => {
							const percent = PERCENT.exec(line)?.[1];
							if (percent !== undefined)
								ctx.progress(Math.min(99, Number(percent) * 100), "Snapshot");
							else if (!line.startsWith("{")) ctx.log(line);
						},
					},
				);
				// the staged dumps are in the snapshot now (or the backup failed): they go either way
				await rm(stage, { recursive: true, force: true }).catch(() => {});
				if (out.code !== 0) {
					step(at("Snapshot"), "failed");
					throw new Error(resticFailure(out.lines, out.code));
				}
				const summary = parseSummary(out.lines);
				const bytes = parseProcessed(out.lines);
				log(
					`snapshot ${summary.snapshotId ? summary.snapshotId.slice(0, 8) : "(no id)"} saved, ${summary.bytesAdded === null ? "unknown size" : bytesWords(summary.bytesAdded)} added${bytes === null ? "" : ` (${bytesWords(bytes)} looked at)`}`,
				);
				step(at("Snapshot"), "done");
				// the new state is in the repository: the copies of replaced volumes go
				if (project) {
					if (retired.length > 0)
						await pruneMirror(mirror, [
							...roots.map((r) => r.path),
							...kept.map((v) => v.path),
						]).catch((error) =>
							log(`an old copy was not removed: ${said(error)}`),
						);
					const memory = readMemory(deps.stack.db, p.itemId);
					const volumeNames = new Set(project.volumes.map((v) => v.name));
					const folders = project.bindMounts.map((b) => b.source);
					if ("projectDir" in project && project.projectDir)
						folders.push(project.projectDir.path);
					writeMemory(
						deps.stack.db,
						p.itemId,
						{
							...memory,
							copied: copiedParts(
								project,
								unit as RemoteProject | RemoteStandalone,
								roots,
								gone,
							),
							copiedAt: clock(),
							retired: memory.retired.filter(
								(x) => !(learned?.retired ?? []).includes(x),
							),
							gone: [
								...new Set([
									...memory.gone.filter((n) => volumeNames.has(n)),
									...planned.gone.map((v) => v.name),
									// what the copy found gone among the folders
									...folders.filter((path) => gone.includes(path)),
								]),
							],
						},
						clock(),
					);
				} else if (p.config.kind === "server-folders") {
					// picked folders: this backup holds all of them (a run that does not find one of them fails)
					writeMemory(
						deps.stack.db,
						p.itemId,
						{
							...readMemory(deps.stack.db, p.itemId),
							copied: p.config.paths,
							copiedExcluding: p.config.excludes.length > 0,
							copiedAt: clock(),
						},
						clock(),
					);
				}

				// ---- retention ----
				step(at("Retention"), "running");
				ctx.progress(null, "Retention");
				// what is not there first, then what the run changed by itself
				const remarks = [goneVolumes, vanished, ...changes].filter(
					(x): x is string => x !== null,
				);
				let note: string | null =
					remarks.length > 0 ? remarks.join("; ") : null;
				try {
					const counts = await cleanUpItemSnapshots({
						setup,
						db: deps.stack.db,
						itemId: p.itemId,
						runId: p.runId,
						snapshotId: summary.snapshotId,
						trigger: p.trigger,
						good: dumpFailed.length === 0,
						retention: p.retention,
						zone: p.zone,
						now: deps.stack.clock(),
						signal: ctx.signal,
					});
					log(`retention: kept ${counts.kept}, removed ${counts.removed}`);
				} catch (error) {
					// the backup itself succeeded: an old snapshot that stays is reported, not a failed backup
					const retentionNote = `retention did not finish: ${said(error)}`;
					note = note ? `${note}; ${retentionNote}` : retentionNote;
					ctx.log(retentionNote);
				}
				step(at("Retention"), "done");

				if (at("Database dumps") >= 0)
					recordDumps(
						deps.stack.db,
						p.itemId,
						deps.stack.clock(),
						dumped,
						dumpFailed,
					);

				// ---- after ----
				const afterFailed = await runAfter();
				// a dump that failed does not stop the files (they are in the snapshot), but the run is failed with the dump's sentence
				const problems = [
					...dumpFailed.map((f) => f.message),
					...(afterFailed ? [afterFailed] : []),
				];
				if (problems.length > 0) throw new Error(problems.join("; "));
				// only now is it said: a run that fails keeps the changes for the next one's note
				if (project) {
					const memory = readMemory(deps.stack.db, p.itemId);
					writeMemory(
						deps.stack.db,
						p.itemId,
						{
							...memory,
							untold: memory.untold.filter((x) => !changes.includes(x)),
						},
						clock(),
					);
				}
				return {
					itemId: p.itemId,
					runId: p.runId,
					snapshotId: summary.snapshotId,
					bytesAdded: summary.bytesAdded,
					bytes,
					// a run's note is kept whole in the list of runs, which allows 1000 characters
					note: note === null ? null : note.slice(0, 900),
					warnings,
					dumps: dumped,
				};
			} catch (error) {
				// the "after" command also runs when the backup did not (the before command failed, rsync broke)
				if (beforeStarted || project?.commands.after) {
					const failed = await runAfter().catch(() => null);
					if (failed) ctx.log(failed);
				}
				await rm(stage, { recursive: true, force: true }).catch(() => {});
				throw error;
			}
		},
	});
}

/** The text of the snapshot's file that says where its volumes were; null when it holds no volume. */
function placesFile(
	roots: ServerManifest["roots"],
	memory: UnitMemory | undefined,
): string | null {
	const volumes: VolumePlaces["volumes"] = {};
	for (const root of roots) {
		if (root.what !== "volume" || root.name === null) continue;
		const mounts = memory?.volumes[root.name]?.mounts;
		if (mounts?.length) volumes[root.name] = mounts;
	}
	return Object.keys(volumes).length > 0
		? JSON.stringify({ v: 1, volumes } satisfies VolumePlaces)
		: null;
}

// ---- restore ----

type RestoreCtx = JobContext<ServerRestoreParams>;

const aside = (path: string, stamp: string) =>
	`${path}.neo-before-restore-${stamp}`;
const copied = (path: string, stamp: string) => `${path}.neo-restored-${stamp}`;

/**
 * Restores to the server it came from. As a copy: next to the original, as `<path>.neo-restored-<stamp>`. In place: the original is
 * moved to `<path>.neo-before-restore-<stamp>` on the server first, then the backup's content is copied to its place; a project is
 * stopped meanwhile. Database dumps: as a file into neo's restore area, or loaded into the running database through ssh.
 */
export function createServerRestoreJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "server.restore",
		params: ServerRestoreParams,
		steps: (p) => {
			if (p.what.kind === "dump")
				return p.what.mode === "file"
					? ["Check the backup", "Restore the dump"]
					: [
							"Check the backup",
							"Fetch the dump",
							...(p.subject === "container"
								? ["Check the container"]
								: ["Stop the other services"]),
							"Load the dump",
							...(p.subject === "container"
								? ["Leave the container as it was"]
								: ["Start the other services"]),
						];
			return restoreLabels(p);
		},
		target: (p) => p.itemId,
		async run(ctx: RestoreCtx) {
			const p = ctx.params;
			const deps = getDeps();
			const setup = setupOf(ctx, deps, p);
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal: ctx.signal,
			});
			if (probe.code !== 0)
				throw new Error(resticFailure(probe.lines, probe.code));
			const snap = await resticSnapshot(setup, p.snapshotId, {
				signal: ctx.signal,
			});
			if (!snap.tags.includes(itemTag(p.itemId)))
				throw new Error("the backup does not belong to this item");
			const manifestText = await resticRun(
				setup,
				["dump", p.snapshotId, `${STAGE_MOUNT}/${MANIFEST_FILE}`],
				{
					readOnlyRepo: true,
					raw: { maxBytes: 256 * 1024 },
					signal: ctx.signal,
				},
			);
			const manifest =
				manifestText.code === 0 ? parseManifest(manifestText.text ?? "") : null;
			if (!manifest)
				throw new Error(
					"the backup does not say which server folders it holds",
				);
			if (p.what.kind === "dump") {
				if (!snap.tags.includes(dumpTag(p.what.service)))
					throw new Error(`the backup holds no dump of ${p.what.service}`);
				return p.what.mode === "file"
					? restoreDumpFile(ctx, deps, setup, p, p.what)
					: loadDumpOnServer(ctx, deps, setup, p, p.what, manifest);
			}
			return restoreFiles(ctx, deps, setup, p, manifest);
		},
	});
}

/** Where a volume was or is mounted, when anything knows. */
type Places = (volume: string) => readonly VolumeMount[] | undefined;

/** Which of the snapshot's roots, and which server paths below them, a request asks for. */
export function restoreTargets(
	manifest: ServerManifest,
	what: ServerRestoreParams["what"],
	places: Places = () => undefined,
): string[] {
	switch (what.kind) {
		case "whole":
			return manifest.roots.map((r) => r.path);
		case "volume": {
			const volumes = manifest.roots.filter((r) => r.what === "volume");
			const root = volumes.find((r) => r.name === what.name);
			if (root) return [root.path];
			// an older backup has it under the name it had then: the one at the same place
			const there = volumes.filter(
				(r) => r.name && samePlace(places(r.name), places(what.name)),
			);
			if (there.length > 1)
				throw new Error(
					"the backup holds more than one volume of that place, so neod cannot tell which one is meant; restore everything as a copy, or pick the files in Browse",
				);
			if (!there[0]) {
				// an older backup holds it under a name nothing connects with this one
				if (
					ANONYMOUS_VOLUME.test(what.name) &&
					volumes.some(
						(r) =>
							ANONYMOUS_VOLUME.test(r.name ?? "") &&
							!places(r.name ?? "")?.length,
					)
				)
					throw new Error(
						"that backup was made before neod noted where each unnamed volume was, so neod cannot tell which one this is; restore everything as a copy, or pick the files in Browse",
					);
				throw new Error(`the backup holds no volume ${what.name}`);
			}
			return [there[0].path];
		}
		case "project-dir": {
			const root = manifest.roots.find((r) => r.what === "project-dir");
			if (!root) throw new Error("the backup holds no project folder");
			return [root.path];
		}
		case "paths": {
			for (const path of what.paths)
				if (
					!manifest.roots.some(
						(r) => path === r.path || path.startsWith(`${r.path}/`),
					)
				)
					throw new Error(`the backup does not hold ${path}`);
			return withoutNested(what.paths);
		}
		case "dump":
			throw new Error("a dump is not restored as files");
	}
}

/** A path of the backup and where it goes on the server; `to` is null when neod cannot tell (then `why` says why). */
export interface Placed {
	path: string;
	to: string | null;
	root: ServerManifest["roots"][number] | undefined;
	why?: string;
}

/**
 * Where each wanted path of a backup goes now. A volume Docker named itself goes to the volume that has its service and path now,
 * never into a folder no volume of the app uses; two volumes of the backup never go into one. Everything else keeps its path.
 */
export function restorePlaces(
	manifest: ServerManifest,
	paths: readonly string[],
	live: LiveUnit,
	places: Places,
): Placed[] {
	const into = new Map<string, Set<string>>();
	const taken = (volume: string, from: string) =>
		into.set(volume, (into.get(volume) ?? new Set()).add(from));
	const unnamed = (root: Placed["root"]) =>
		root?.what === "volume" && ANONYMOUS_VOLUME.test(root.name ?? "");
	const placed = paths.map((path): Placed & { volume?: string } => {
		const root = rootOf(manifest, path);
		if (!root || !unnamed(root)) {
			if (root?.what === "volume" && root.name) taken(root.name, root.name);
			return { path, root, to: path };
		}
		const name = root.name as string;
		const at = places(name);
		const same = live.volumes.find((v) => v.name === name);
		const here = same
			? [same]
			: live.volumes.filter((v) => samePlace(v.mounts, at));
		const [found] = here;
		if (here.length !== 1 || !found?.mountpoint)
			return {
				path,
				root,
				to: null,
				why: !at?.length
					? "nothing says where the app had it"
					: here.length > 1
						? "more than one volume is at that place now"
						: "the app has no volume at that place now",
			};
		taken(found.name, name);
		return {
			path,
			root,
			to: `${found.mountpoint}${path.slice(root.path.length)}`,
			volume: found.name,
		};
	});
	return placed.map(({ volume, ...p }) =>
		volume && volume !== p.root?.name && (into.get(volume)?.size ?? 0) > 1
			? {
					...p,
					to: null,
					why: "two volumes of the backup would go into one",
				}
			: p,
	);
}

/**
 * Moves what was unpacked into the restore area. On one file system that is a rename, which needs no room; across two it is a
 * second copy, which is checked first and removed when it does not end.
 */
async function intoRestoreArea(
	deps: BackupJobDeps,
	from: string,
	to: string,
): Promise<void> {
	try {
		await rename(from, to);
		return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
	}
	const bytes = await folderBytes(from);
	if (bytes === null)
		throw new Error(
			"the size of the copy could not be worked out, so the room for it cannot be checked",
		);
	const problem = await roomProblem(spaceDepsOf(deps), dirname(to), bytes);
	if (problem)
		throw new Error(
			`${problem}. The copy cannot be kept in the restore area of this host`,
		);
	try {
		await cp(from, to, { recursive: true, verbatimSymlinks: true });
	} catch (error) {
		await rm(to, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
}

/** A dump is unpacked on this host: it must fit beside the reserve where it goes. */
async function assertRoomForDump(
	ctx: RestoreCtx,
	deps: BackupJobDeps,
	setup: ResticSetup,
	p: ServerRestoreParams,
	service: string,
	dir: string,
): Promise<void> {
	const bytes = await snapshotBytes(
		setup,
		p.snapshotId,
		[dumpPath(service)],
		ctx.signal,
	);
	const problem = await roomProblem(spaceDepsOf(deps), dir, bytes);
	if (problem)
		throw new Error(`${problem}. There is no room for the dump on this host`);
}

/** The steps of restoring files: the project or container is stopped around an in-place restore. */
function restoreLabels(p: ServerRestoreParams): string[] {
	const inPlace = p.target === "in-place";
	return [
		"Connect",
		"Fetch from the backup",
		...(inPlace
			? [`Stop the ${p.subject}`, "Move the current content aside"]
			: []),
		"Copy the restored files",
		...(inPlace ? [`Start the ${p.subject}`] : []),
	];
}

async function restoreFiles(
	ctx: RestoreCtx,
	deps: BackupJobDeps,
	setup: ResticSetup,
	p: ServerRestoreParams,
	manifest: ServerManifest,
) {
	const inPlace = p.target === "in-place";
	const labels = restoreLabels(p);
	const what = p.subject;
	const stopLabel = `Stop the ${what}`;
	const startLabel = `Start the ${what}`;
	const at = (label: string) => labels.indexOf(label);
	// where the volumes were when the backup was made, else what neod learned since
	const memory = readMemory(deps.stack.db, p.itemId);
	let then: VolumePlaces["volumes"] = {};
	if (
		manifest.roots.some(
			(r) => r.what === "volume" && ANONYMOUS_VOLUME.test(r.name ?? ""),
		)
	) {
		const file = await resticRun(
			setup,
			["dump", p.snapshotId, `${STAGE_MOUNT}/${VOLUMES_FILE}`],
			{
				readOnlyRepo: true,
				raw: { maxBytes: 256 * 1024 },
				signal: ctx.signal,
			},
		);
		if (file.code === 0) then = parsePlaces(file.text ?? "");
	}
	const places: Places = (name) => then[name] ?? memory.volumes[name]?.mounts;
	const paths = restoreTargets(manifest, p.what, places);
	for (const path of paths)
		if (!RemoteBackupPath.safeParse(path).success)
			throw new Error(`${path} is not a path neod restores`);

	ctx.step(at("Connect"), "running");
	ctx.progress(null, "Connect");
	const { remote, conn } = connect(ctx, deps, p.serverId);
	const facts = await remote.test(conn, ctx.signal).catch((error) => {
		throw new Error(`The server cannot be reached: ${said(error)}`);
	});
	if (!facts.rights.rsync)
		throw new Error(
			"rsync is not installed on the server; neod needs it to copy files",
		);
	const elevate = !facts.rights.root && facts.rights.sudo;
	const sudo = elevate;
	if (p.subject === "container" && !manifest.container)
		throw new Error("the backup does not say which container it holds");
	let container =
		p.subject === "container" ? (manifest.container ?? null) : null;
	// a container that was deployed again has another name, and unnamed volumes other names: the server says which
	const unnamed = paths.some((path) => {
		const root = rootOf(manifest, path);
		return root?.what === "volume" && ANONYMOUS_VOLUME.test(root.name ?? "");
	});
	let live: LiveUnit = { volumes: [], binds: [] };
	if (unnamed || (inPlace && container)) {
		if (!facts.rights.docker)
			throw new Error("The SSH user cannot use docker on the server");
		let found: RemoteProject | RemoteStandalone | undefined;
		if (container) {
			const followed = followContainer(
				await remote.standalone(conn, facts.rights.dockerSudo, ctx.signal),
				container,
			);
			if (followed.ambiguous > 0)
				throw new Error(
					`${followed.ambiguous} containers of this app are on the server (it is being deployed), so nothing was changed; try again`,
				);
			found = followed.found;
			container = found?.name ?? container;
		} else
			found = (
				await remote.projects(conn, facts.rights.dockerSudo, ctx.signal)
			).find((x) => x.project === manifest.project);
		if (
			found &&
			("containers" in found
				? found.containers.some((c) => c.partial)
				: found.partial)
		)
			throw new Error(
				"Docker on the server could not read the app in full, so neod cannot tell where its volumes are; nothing was changed",
			);
		if (found) live = liveUnit(found);
	}
	const placed = restorePlaces(manifest, paths, live, places);
	const wordsOf = (name: string | null | undefined) =>
		volumeWords({ name: name ?? "", mounts: places(name ?? "") });
	const unplaced = placed.filter((x) => x.to === null);
	if (inPlace && unplaced.length > 0)
		throw new Error(
			`${unplaced.map((x) => `${wordsOf(x.root?.name)} (${x.why})`).join("; ")}: neod cannot tell which volume of the app this belongs to now, so nothing was changed. Restore it as a copy, or restore the other parts one at a time`,
		);
	if (unplaced.length > 0 && !p.restoreDir)
		throw new Error("there is no folder for the copy; start the restore again");
	for (const { to } of placed) {
		if (to === null) continue;
		if (inPlace) {
			const problem = serverInPlaceProblem(to);
			if (problem) throw new Error(`${to}: ${problem}`);
		}
		const name = inPlace ? aside(to, p.stamp) : copied(to, p.stamp);
		if (name.length > 1024)
			throw new Error(`${to} is too long to restore next to itself`);
	}
	// what is stopped around an in-place restore: the compose project, or the one container
	const unit: { project: string } | { container: string } | null =
		p.subject === "container"
			? container
				? { container }
				: null
			: manifest.project
				? { project: manifest.project }
				: null;
	ctx.step(at("Connect"), "done");
	const targets = placed.flatMap((x) => (x.to === null ? [] : [x.to]));

	// the picked parts of the snapshot are restored into a folder of this host first: they must fit beside the reserve
	let wanted = 0;
	const listed = await resticRun(
		setup,
		[
			"ls",
			p.snapshotId,
			"--recursive",
			...paths.map((path) => snapshotPathOf(path)),
		],
		{
			readOnlyRepo: true,
			json: true,
			signal: ctx.signal,
			onFullLine: (line) => {
				for (const node of parseLsNodes([line]))
					if (node.type === "file") wanted += node.size;
			},
		},
	);
	if (listed.code !== 0)
		throw new Error(resticFailure(listed.lines, listed.code));
	const noRoom = await roomProblem(spaceDepsOf(deps), setup.scratchDir, wanted);
	if (noRoom)
		throw new Error(
			`${noRoom}. The backup is unpacked on this host before it is copied to the server`,
		);

	const staging = await mkdtemp(join(setup.scratchDir, "server-restore-"));
	let stopped = false;
	// a container that was not running is left as it is, so its start step has nothing to do
	let leftStopped = false;
	let failure: unknown = null;
	let result: Record<string, unknown> | undefined;
	const movedAside: string[] = [];
	/** What went into the restore area of this host instead of the server. */
	const here: string[] = [];
	/** The folder for that was made by this run. */
	let madeHere = false;
	try {
		ctx.step(at("Fetch from the backup"), "running");
		ctx.progress(null, "Fetch from the backup");
		const out = await resticRun(
			setup,
			[
				"restore",
				p.snapshotId,
				"--target",
				"/out",
				// a pattern: `\\` and the wildcard characters of a name are escaped, so that it matches this path and what is below it
				...paths.flatMap((path) => [
					"--include",
					resticPattern(snapshotPathOf(path)),
				]),
			],
			{
				readOnlyRepo: true,
				signal: ctx.signal,
				mounts: [
					{
						source: staging,
						target: "/out",
						readOnly: false,
						type: "bind" as const,
					},
				],
				onLine: (line) => ctx.log(line),
			},
		);
		await giveToNeo(ctx, p.image, staging);
		if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
		ctx.step(at("Fetch from the backup"), "done");

		if (inPlace && unit) {
			ctx.step(at(stopLabel), "running");
			ctx.progress(null, stopLabel);
			// a container the owner had stopped stays stopped: it is neither stopped nor started here
			if (
				"container" in unit &&
				(await containerStopped(
					remote,
					conn,
					unit.container,
					facts.rights.dockerSudo,
					ctx.signal,
				))
			) {
				leftStopped = true;
				ctx.log(
					`The container ${unit.container} is not running; it is left stopped`,
				);
			} else {
				stopped = true;
				await power(
					remote,
					conn,
					unit,
					"stop",
					facts.rights.dockerSudo,
					ctx.signal,
				);
			}
			ctx.step(at(stopLabel), "done");
		}
		if (inPlace) {
			ctx.step(at("Move the current content aside"), "running");
			ctx.progress(null, "Move the current content aside");
			for (const path of targets) {
				await remote.moveAside(
					conn,
					{ from: path, to: aside(path, p.stamp), sudo },
					ctx.signal,
				);
				movedAside.push(path);
			}
			ctx.step(at("Move the current content aside"), "done");
		}

		ctx.step(at("Copy the restored files"), "running");
		ctx.progress(null, "Copy the restored files");
		const restoredTo: string[] = [];
		for (const { path, to, root } of placed) {
			const local = join(staging, snapshotPathOf(path));
			const info = await stat(local).catch(() => null);
			if (!info) throw new Error(`the backup does not hold ${path}`);
			if (to === null) {
				// no volume of the app to copy it beside: a folder on this host, never a folder of the server that nothing uses
				const dest = join(
					p.restoreDir as string,
					`volume-${(root?.name ?? "").slice(0, 12)}`,
					path.slice(root?.path.length ?? 0),
				);
				await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
				madeHere = true;
				await intoRestoreArea(deps, local, dest);
				ctx.log(
					`${wordsOf(root?.name)}: neod cannot tell which volume of the app this belongs to now, so it is copied to ${dest} on this host`,
				);
				here.push(dest);
				continue;
			}
			const target = inPlace ? to : copied(to, p.stamp);
			const tail: string[] = [];
			const pushed = await remote.push(
				conn,
				{ source: local, isDir: info.isDirectory(), target, elevate },
				{
					onLine: (line) => {
						tail.push(line);
						if (tail.length > 40) tail.shift();
						ctx.log(line);
					},
					signal: ctx.signal,
				},
			);
			const failed = rsyncPushFailure(pushed.code, tail);
			if (failed) throw new Error(`${path}: ${failed}`);
			restoredTo.push(target);
		}
		ctx.step(at("Copy the restored files"), "done");
		result = {
			itemId: p.itemId,
			runId: p.runId,
			snapshotId: p.snapshotId,
			restoredTo: restoredTo[0] ?? here[0] ?? null,
			/** On the server. */
			restoredToAll: restoredTo,
			/** On this host, with the folder that holds them. */
			restoredHere: here,
			restoredHereDir: here.length > 0 ? (p.restoreDir ?? null) : null,
			keptAside: inPlace ? targets.map((x) => aside(x, p.stamp)) : [],
		};
	} catch (error) {
		failure = error;
		// a restore that stops half way must say where the old content is
		if (movedAside.length > 0 && error instanceof Error)
			failure = new Error(
				`${error.message}; the previous content is kept in ${movedAside.map((x) => aside(x, p.stamp)).join(", ")}`,
			);
		// a folder with nothing in it goes; one with a part in it is named
		if (madeHere && here.length === 0 && p.restoreDir)
			await rm(p.restoreDir, { recursive: true, force: true }).catch(() => {});
		else if (here.length > 0 && failure instanceof Error)
			failure = new Error(
				`${failure.message}; what was already restored on this host is in ${p.restoreDir}`,
			);
	}
	// the project runs again, whatever happened; a failed start is added to the first failure
	if (stopped && unit) {
		ctx.step(at(startLabel), "running");
		try {
			await power(
				remote,
				conn,
				unit,
				"start",
				facts.rights.dockerSudo,
				new AbortController().signal,
			);
			ctx.step(at(startLabel), "done");
		} catch (error) {
			ctx.step(at(startLabel), "failed");
			const text = `the ${what} did not start again: ${said(error)}`;
			failure =
				failure instanceof Error
					? new Error(`${failure.message}; ${text}`)
					: new Error(text);
		}
	} else if (leftStopped) ctx.step(at(startLabel), "done");
	await rm(staging, { recursive: true, force: true }).catch(() => {});
	if (failure) throw failure;
	return result as Record<string, unknown>;
}

async function restoreDumpFile(
	ctx: RestoreCtx,
	deps: BackupJobDeps,
	setup: ResticSetup,
	p: ServerRestoreParams,
	what: Extract<ServerRestoreParams["what"], { kind: "dump" }>,
) {
	if (!what.destDir) throw new Error("no folder was given for the dump");
	ctx.step(0, "done");
	ctx.step(1, "running");
	ctx.progress(null, "Restore the dump");
	await mkdir(what.destDir, { recursive: true, mode: 0o700 });
	await assertRoomForDump(
		ctx,
		deps,
		setup,
		p,
		what.service,
		what.destDir,
	).catch(async (error) => {
		await rm(what.destDir as string, { recursive: true, force: true });
		throw error;
	});
	const wanted = dumpPath(what.service);
	const out = await resticRun(
		setup,
		["restore", p.snapshotId, "--target", "/out", "--include", wanted],
		{
			readOnlyRepo: true,
			signal: ctx.signal,
			mounts: [
				{
					source: what.destDir,
					target: "/out",
					readOnly: false,
					type: "bind" as const,
				},
			],
			onLine: (line) => ctx.log(line),
		},
	);
	await giveToNeo(ctx, p.image, what.destDir);
	if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
	const to = join(what.destDir, dumpFileName(what.service));
	await rename(join(what.destDir, wanted), to).catch(() => {
		throw new Error("the dump was not in the restored backup");
	});
	await rm(join(what.destDir, "dumps"), { recursive: true, force: true });
	ctx.step(1, "done");
	return {
		itemId: p.itemId,
		runId: p.runId,
		snapshotId: p.snapshotId,
		service: what.service,
		mode: "file" as const,
		restoredTo: what.destDir,
		file: to,
	};
}

const READY_WAIT_MS = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadDumpOnServer(
	ctx: RestoreCtx,
	deps: BackupJobDeps,
	setup: ResticSetup,
	p: ServerRestoreParams,
	what: Extract<ServerRestoreParams["what"], { kind: "dump" }>,
	manifest: ServerManifest,
) {
	// a compose project (its service's container) or the one container the item is
	const isContainer = p.subject === "container";
	const project = isContainer ? manifest.container : manifest.project;
	if (!project)
		throw new Error(
			isContainer
				? "this backup has no container to load a dump into"
				: "this backup has no compose project to load a dump into",
		);
	if (isContainer && what.service !== project)
		throw new Error(
			`${what.service} is not the container of this backup (${project})`,
		);
	const { remote, conn } = connect(ctx, deps, p.serverId);
	const facts = await remote.test(conn, ctx.signal).catch((error) => {
		throw new Error(`The server cannot be reached: ${said(error)}`);
	});
	if (!facts.rights.docker)
		throw new Error("The SSH user cannot use docker on the server");
	const sudo = facts.rights.dockerSudo;
	// the container this backup is of may have been deployed again since, under a new name
	const target = isContainer
		? (followContainer(await remote.standalone(conn, sudo, ctx.signal), project)
				.found?.name ?? project)
		: project;
	const service = stableName(what.service);
	const isService = (name: string | null) =>
		name !== null && stableName(name) === service;
	ctx.step(0, "done");
	const staging = await mkdtemp(join(setup.scratchDir, "dump-load-"));
	let stoppedServices: string[] = [];
	let startedTarget = false;
	let failure: unknown = null;
	let messages = 0;
	const wanted = dumpPath(what.service);
	const containersOf = async (): Promise<{ id: string; running: boolean }[]> =>
		isContainer
			? (await remote.standalone(conn, sudo, ctx.signal)).filter(
					(c) => c.name === target,
				)
			: ((await remote.projects(conn, sudo, ctx.signal))
					.find((x) => x.project === project)
					?.containers.filter((c) => isService(c.service)) ?? []);
	/** The name compose knows the service by now. */
	let composeService: string = what.service;
	/** Starts or stops what holds the database: the service in its project, or the container. */
	const switchTarget = (action: "start" | "stop", signal: AbortSignal) =>
		isContainer
			? remote.container(conn, { name: target, action, sudo }, signal)
			: remote.compose(
					conn,
					{ project, action, sudo, services: [composeService] },
					signal,
				);
	try {
		ctx.step(1, "running");
		ctx.progress(null, "Fetch the dump");
		await assertRoomForDump(ctx, deps, setup, p, what.service, staging);
		const out = await resticRun(
			setup,
			["restore", p.snapshotId, "--target", "/out", "--include", wanted],
			{
				readOnlyRepo: true,
				signal: ctx.signal,
				mounts: [
					{
						source: staging,
						target: "/out",
						readOnly: false,
						type: "bind" as const,
					},
				],
				onLine: (line) => ctx.log(line),
			},
		);
		await giveToNeo(ctx, p.image, staging);
		if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
		const file = join(staging, wanted);
		if (!(await stat(file).catch(() => null)))
			throw new Error("the dump was not in the restored backup");
		ctx.step(1, "done");

		let mine = await containersOf();
		if (mine.length === 0)
			throw new Error(
				isContainer
					? `The container ${target} is not on the server (it was renamed or removed); start it again under that name, then load the dump`
					: `${what.service} has no container on the server; deploy the project there, then load the dump`,
			);

		ctx.step(2, "running");
		ctx.progress(
			null,
			isContainer ? "Check the container" : "Stop the other services",
		);
		// the other services of a project stop meanwhile; a container stands alone
		const all = isContainer
			? undefined
			: (await remote.projects(conn, sudo, ctx.signal)).find(
					(x) => x.project === project,
				);
		composeService =
			all?.containers.find((c) => isService(c.service))?.service ??
			what.service;
		stoppedServices = [
			...new Set(
				(all?.containers ?? [])
					.filter((c) => c.running && c.service && !isService(c.service))
					.map((c) => c.service as string),
			),
		];
		if (stoppedServices.length > 0) {
			ctx.log(`stopping ${stoppedServices.join(", ")}`);
			await remote.compose(
				conn,
				{ project, action: "stop", sudo, services: stoppedServices },
				ctx.signal,
			);
		}
		if (!mine.some((c) => c.running)) {
			ctx.log(`starting ${what.service} for the load`);
			startedTarget = true;
			await switchTarget("start", ctx.signal);
			const until = Date.now() + READY_WAIT_MS;
			for (;;) {
				mine = await containersOf();
				if (mine.some((c) => c.running)) break;
				if (Date.now() > until)
					throw new Error(`${what.service} did not start`);
				await sleep(500);
			}
		}
		ctx.step(2, "done");

		ctx.step(3, "running");
		ctx.progress(null, "Load the dump");
		const running = mine.find((c) => c.running);
		if (!running) throw new Error(`${what.service} is not running`);
		const done = await loadDump(
			sshDumpTransport(remote, conn, sudo),
			{ service: what.service, container: running.id, engine: what.engine },
			file,
			ctx.signal,
		);
		// a load that returns had no error: the client stops at the first one and the load fails with it
		messages = done.messages;
		ctx.step(3, "done");
	} catch (error) {
		failure = error;
	} finally {
		ctx.step(4, "running");
		const nobody = new AbortController().signal;
		try {
			if (stoppedServices.length > 0)
				await remote.compose(
					conn,
					{ project, action: "start", sudo, services: stoppedServices },
					nobody,
				);
			if (startedTarget) await switchTarget("stop", nobody);
			ctx.step(4, "done");
		} catch (error) {
			ctx.step(4, "failed");
			const text = isContainer
				? `the container was not left as it was: ${said(error)}`
				: `the project did not start again: ${said(error)}`;
			failure = failure
				? new Error(`${(failure as Error).message}; ${text}`)
				: new Error(text);
		}
		await rm(staging, { recursive: true, force: true }).catch(() => {});
	}
	if (failure) throw failure;
	return {
		itemId: p.itemId,
		runId: p.runId,
		snapshotId: p.snapshotId,
		service: what.service,
		mode: "load" as const,
		messages,
		restoredTo: null,
		file: null,
	};
}

export const serverBackupJob = createServerBackupJob(() => envBackupJobDeps());
export const serverRestoreJob = createServerRestoreJob(() =>
	envBackupJobDeps(),
);

import { chmod, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ComposeProject, DockerDriver } from "@neo/host";
import {
	BindKey,
	bindKey,
	bindSnapshotPath,
	bindTag,
	DumpEngine,
	NormalisedAbsolutePath,
	RetentionPolicy,
	ServiceName,
	StackId,
	StackName,
	StackVolumePlace,
	VolumeName,
} from "@neo/shared";
import { z } from "zod";
import { cleanUpSnapshots, runTag } from "../../backups/cleanup.js";
import { checkBind, storedBinds } from "../../backups/docker/binds.js";
import {
	type BackupJobDeps,
	envBackupJobDeps,
	passwordOf,
} from "../../backups/docker/job-deps.js";
import {
	parseSummary,
	type ResticSetup,
	resticFailure,
	resticRun,
	stackTag,
} from "../../backups/docker/restic.js";
import {
	goneSentence,
	placeKey,
	placeTag,
} from "../../backups/docker/unnamed.js";
import {
	DUMP_TIMEOUT_MS,
	type DumpDone,
	type DumpFailed,
	type DumpTarget,
	takeDumps,
} from "../../backups/dumps/dump.js";
import {
	DUMPS_DIR,
	dumpTag,
	STOPPED_TAG,
} from "../../backups/dumps/scripts.js";
import { localDumpTransport } from "../../backups/dumps/transport.js";
import { ASIDE_EXCLUDE } from "../../backups/folders/aside.js";
import { freeBudget, spaceDepsOf } from "../../backups/space.js";
import { SleepStore } from "../../sleep/store.js";
import { composeProjectOf, stackLayout } from "../../stacks/layout.js";
import { StackStore } from "../../stacks/store.js";
import { defineJob } from "../service.js";

export const VolumeBackupParams = z.object({
	stack: StackName,
	stackId: StackId,
	/** The `docker_backup_run` row this job reports into. */
	runId: z.string().min(1).max(64),
	/** `/mnt/neo/<share>/<folder>`, made and confined by the server. */
	repoDir: NormalisedAbsolutePath,
	/** `repo@sha256:<digest>` of the restic image. */
	image: z.string().min(3).max(300),
	/** The local volumes to back up; each is mounted read-only at `/data/<name>`. */
	volumes: z.array(VolumeName).max(200),
	/** Volumes on the NAS: not backed up, named in the log. */
	skipped: z.array(VolumeName).max(200).default([]),
	/**
	 * Which of `volumes` have no name of their own, and where each of the service's containers has them: the snapshot records it,
	 * so that a restore finds them again after their names changed.
	 */
	unnamed: z
		.array(
			z.strictObject({
				name: VolumeName,
				service: z.string().min(1).max(100),
				path: z.string().min(1).max(4096),
				number: z.number().int().positive().max(999_999),
				label: z.string().max(4400),
			}),
		)
		.max(400)
		.default([]),
	/** Places that are switched on where the service has no volume now: said, not backed up. */
	gone: z.array(StackVolumePlace).max(200).default([]),
	/** `pre-update`: the safety copy of an auto-update run (no retention of its own, see `PRE_UPDATE_TAG`). */
	trigger: z.enum(["manual", "scheduled", "pre-update"]).default("manual"),
	/** After a successful backup the services stay stopped (the update that follows recreates them); a failure starts them again. */
	leaveStopped: z.boolean().default(false),
	/** Extra restic tags, for example `pre-update` and `autoupdate:<run id>`. */
	extraTags: z
		.array(z.string().regex(/^[a-z0-9:-]{1,80}$/))
		.max(4)
		.default([]),
	/**
	 * The database dumps to take before the files (B5): the service and its engine. The container is looked up when the job runs;
	 * no credential is ever a parameter, the dump script reads them inside the container.
	 */
	dumps: z
		.array(z.strictObject({ service: ServiceName, engine: DumpEngine }))
		.max(50)
		.default([]),
	/** The project folder, mounted read-only at `/data/_project`. */
	projectDir: NormalisedAbsolutePath.nullable(),
	/** Folders in it that are left out: old copies of data that lies on another disk now. */
	leftOut: z.array(z.string().min(1).max(300)).max(500).default([]),
	/**
	 * The bind mounts the owner switched on (B8): each folder (or file) is mounted read-only at `/data/_bind/<key>`. The server has
	 * checked them; the job checks them again against the same rule, the real path and the stack's stored switches.
	 */
	binds: z
		.array(
			z.strictObject({
				key: BindKey,
				source: NormalisedAbsolutePath,
				file: z.boolean(),
			}),
		)
		.max(50)
		.default([]),
	/**
	 * Bind mounts that are switched on but that a backup could not take (a folder that is gone, a drive that is away, a place the rule
	 * refuses). The rest is backed up all the same; the run ends failed with these sentences (RB3 I2). Only sentences, never mounted.
	 */
	failedBinds: z
		.array(
			z.strictObject({
				source: z.string().min(1).max(1024),
				message: z.string().min(1).max(500),
			}),
		)
		.max(50)
		.default([]),
	/** Places no bind mount may lie in besides the fixed list: the repository's own share mount. */
	denied: z.array(NormalisedAbsolutePath).max(10).default([]),
	stopDuringBackup: z.boolean(),
	retention: RetentionPolicy,
	/** The host's time zone: retention counts days in it. */
	zone: z.string().min(1).max(64),
});
export type VolumeBackupParams = z.infer<typeof VolumeBackupParams>;

/** Neo's own state is never backed up: it holds the vault key, the stacks' secrets and the tunnel token. */
const NEO_STATE = ["/var/lib/neo", "/etc/neo", "/var/lib/neo-cloudflared"];
export const isNeoState = (path: string): boolean =>
	NEO_STATE.some((root) => path === root || path.startsWith(`${root}/`));

/** The tag of a snapshot taken before an auto-update: the normal retention never forgets it (auto-update forgets them itself). */
export const PRE_UPDATE_TAG = "pre-update";

const LABELS = {
	check: "Check target",
	dump: "Database dumps",
	stop: "Stop stack",
	backup: "Back up",
	start: "Start stack",
	retention: "Retention",
} as const;

const PERCENT = /"percent_done":\s*([0-9.]+)/;

/** How long a database that was just woken for its dump gets to accept connections. */
const WOKEN_WAIT_MS = 60_000;
const WOKEN_RETRY_MS = 3_000;

/**
 * A sleeping stack has no database running: starts or unpauses these services and returns what puts them back the way
 * they were.
 */
async function wakeForDumps(
	docker: DockerDriver,
	project: ComposeProject,
	services: string[],
	log: (line: string) => void,
): Promise<() => Promise<void>> {
	const mine = (
		await docker.containers({ project: project.name, all: true })
	).filter((c) => c.project === project.name);
	const inState = (paused: boolean) => [
		...new Set(
			mine
				.filter(
					(c) =>
						(c.state === "paused") === paused &&
						c.state !== "running" &&
						services.includes(c.service ?? ""),
				)
				.map((c) => c.service as string),
		),
	];
	const paused = inState(true);
	const stopped = inState(false);
	const run = async (
		action: "start" | "stop" | "pause" | "unpause",
		names: string[],
	) => {
		if (names.length === 0) return;
		log(`the stack sleeps: ${action} ${names.join(", ")}`);
		await docker.compose.action(project, action, {
			services: names,
			onLine: log,
		});
	};
	const back = async () => {
		await run("pause", paused);
		await run("stop", stopped);
	};
	try {
		await run("unpause", paused);
		await run("start", stopped);
	} catch (error) {
		await back().catch(() => undefined);
		throw error;
	}
	return back;
}

/** What a backup took, for the state of the item (a part that is switched on but not in the newest backup is not protected). */
const partsOf = (p: VolumeBackupParams) => ({
	volumes: p.volumes,
	project: p.projectDir !== null,
	binds: p.binds.map((b) => b.key),
	places: [
		...new Map(
			p.unnamed.map(({ name, service, path }) => [
				placeKey({ service, path }),
				{ name, service, path },
			]),
		).values(),
	],
});

/** The steps of a run, in order: the database dumps come right after the check and before the stack is stopped. */
function stepLabels(p: {
	dumps: readonly unknown[];
	stopDuringBackup: boolean;
}): string[] {
	return [
		LABELS.check,
		...(p.dumps.length > 0 ? [LABELS.dump] : []),
		...(p.stopDuringBackup ? [LABELS.stop] : []),
		LABELS.backup,
		...(p.stopDuringBackup ? [LABELS.start] : []),
		LABELS.retention,
	];
}

/**
 * Backs up one stack to the restic repository on a NAS share (4.4): its local volumes and its project folder, read-only,
 * as one snapshot tagged `neo`, `stack:<name>` and `volume:<v>`. With `stopDuringBackup` the running services are stopped
 * first and started again in every case, also after a failure. Old snapshots are forgotten by the host-zone retention
 * (2c's `selectToKeep`), never by restic's own `--keep-*` (which counts days in UTC).
 */
/** A folder of the project folder as a pattern of restic: exactly that one, whatever is in its name. */
export const projectPattern = (key: string): string =>
	`/data/_project/${key.replace(/[\\*?[\]]/g, "\\$&")}`;

export function createVolumeBackupJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "volume.backup",
		params: VolumeBackupParams,
		steps: (p) => stepLabels(p),
		target: (p) => p.stack,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const stackDeps = deps.stack;
			const row = new StackStore(stackDeps.db).byId(p.stackId);
			if (!row || row.name !== p.stack)
				throw new Error("the stack does not exist any more");
			if (p.projectDir && isNeoState(p.projectDir))
				throw new Error(
					"the project folder is inside neod's own state, which is never backed up",
				);
			// the bind mounts again, against the rule, where they really lead and the stack's own switches
			const switched = new Set(
				storedBinds(stackDeps.db, row.id)
					.filter((b) => b.enabled)
					.map((b) => b.source),
			);
			const binds: { key: string; source: string; mount: string }[] = [];
			for (const bind of p.binds) {
				if (bind.key !== bindKey(bind.source))
					throw new Error(`${bind.source} does not have the name it is given`);
				if (!switched.has(bind.source))
					throw new Error(`${bind.source} is not switched on for this stack`);
				const checked = await checkBind(bind.source, {
					denied: p.denied,
					projectsRoot: stackDeps.roots.projects,
					...(deps.bindRoots ? { roots: deps.bindRoots } : {}),
				});
				binds.push({ key: bind.key, source: bind.source, mount: checked.real });
			}
			const setup: ResticSetup = {
				docker: ctx.host.docker,
				image: p.image,
				repoDir: p.repoDir,
				cacheDir: deps.cacheDir,
				scratchDir: ctx.dir ?? stackDeps.tmpDir ?? "/tmp",
				password: passwordOf(deps),
				jobId: ctx.id,
			};
			const stopping = p.stopDuringBackup;
			const labels = stepLabels(p);
			const at = (label: string) => labels.indexOf(label);
			const idx = {
				check: at(LABELS.check),
				dump: at(LABELS.dump),
				stop: at(LABELS.stop),
				backup: at(LABELS.backup),
				start: at(LABELS.start),
				retention: at(LABELS.retention),
			};

			// ---- Check target: the repository opens with the password (seen from the host, where the share is mounted) ----
			ctx.step(idx.check, "running");
			ctx.progress(null, LABELS.check);
			ctx.log(`${p.trigger} backup of ${p.stack}`);
			for (const v of p.skipped)
				ctx.log(`skipping ${v}: a volume on the NAS is already there`);
			for (const f of p.failedBinds)
				ctx.log(`skipping the bind mount ${f.source}: ${f.message}`);
			for (const v of p.unnamed)
				ctx.log(`the unnamed volume ${v.label} is ${v.name}`);
			for (const place of p.gone) ctx.log(goneSentence(place));
			if (p.unnamed.length > 0) {
				// Docker would make a volume that is gone anew, empty, for the copy: an empty one must not stand in for the data
				const there = new Set(
					(await ctx.host.docker.volumes()).map((v) => v.name),
				);
				const lost = p.unnamed.find((v) => !there.has(v.name));
				if (lost)
					throw new Error(
						`The unnamed volume ${lost.label} changed while the backup was starting. Run the backup again.`,
					);
			}
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal: ctx.signal,
			});
			if (probe.code !== 0)
				throw new Error(resticFailure(probe.lines, probe.code));
			ctx.step(idx.check, "done");

			const project = composeProjectOf(
				row.name,
				stackLayout(stackDeps.roots, row),
			);

			// ---- Database dumps: taken while the databases run, before the stack is stopped for its files (B5) ----
			let staged: string | null = null;
			let dumped: DumpDone[] = [];
			const dumpFailed: DumpFailed[] = [];
			if (p.dumps.length > 0) {
				ctx.step(idx.dump, "running");
				ctx.progress(null, LABELS.dump);
				let back: (() => Promise<void>) | null = null;
				try {
					staged = await mkdtemp(join(setup.scratchDir, "dumps-"));
					await chmod(staged, 0o700);
					if (
						new SleepStore(stackDeps.db).get(row.id)?.record.state === "asleep"
					)
						back = await wakeForDumps(
							ctx.host.docker,
							project,
							p.dumps.map((d) => d.service),
							(line) => ctx.log(line),
						);
					const running = await ctx.host.docker.containers({
						project: row.name,
					});
					const targets: DumpTarget[] = [];
					for (const wanted of p.dumps) {
						const found = running.find(
							(c) => c.service === wanted.service && c.state === "running",
						);
						if (found)
							targets.push({
								service: wanted.service,
								container: found.id,
								engine: wanted.engine,
							});
						else {
							const message = `The dump of ${wanted.service} failed: ${wanted.service} has no running container`;
							dumpFailed.push({ service: wanted.service, message });
							ctx.log(message);
						}
					}
					const dir = staged;
					const take = async (wanted: DumpTarget[]) =>
						takeDumps(
							localDumpTransport(ctx.host.docker),
							wanted,
							dir,
							ctx.signal,
							(line) => ctx.log(line),
							{
								budget: await freeBudget(spaceDepsOf(deps), dir),
								timeoutMs: DUMP_TIMEOUT_MS,
							},
						);
					let taken = await take(targets);
					// a database that was just woken may not accept connections yet
					const until = Date.now() + WOKEN_WAIT_MS;
					while (
						back &&
						taken.failed.length > 0 &&
						!ctx.signal.aborted &&
						Date.now() < until
					) {
						await delay(WOKEN_RETRY_MS);
						const again = await take(
							targets.filter((t) =>
								taken.failed.some((f) => f.service === t.service),
							),
						);
						taken = {
							done: [...taken.done, ...again.done],
							failed: again.failed,
						};
					}
					dumped = taken.done;
					dumpFailed.push(...taken.failed);
				} catch (error) {
					if (staged) await rm(staged, { recursive: true, force: true });
					throw error;
				} finally {
					// before the files are read: they are copied with the stack as it sleeps
					await back?.().catch((error) =>
						ctx.log(
							`the stack could not be put back to sleep: ${error instanceof Error ? error.message : String(error)}`,
						),
					);
				}
				ctx.step(idx.dump, dumpFailed.length > 0 ? "failed" : "done");
			}

			let stopped: string[] = [];
			let result: {
				snapshotId: string | null;
				bytesAdded: number | null;
			} = { snapshotId: null, bytesAdded: null };
			let failure: unknown = null;
			try {
				if (stopping) {
					ctx.step(idx.stop, "running");
					ctx.progress(null, LABELS.stop);
					const running = (
						await ctx.host.docker.containers({ project: row.name })
					).filter((c) => c.state === "running" && c.service);
					stopped = [...new Set(running.map((c) => c.service as string))];
					if (stopped.length > 0) {
						ctx.log(`stopping ${stopped.join(", ")}`);
						// the services are recorded before the stop: a stop that fails half way is still undone in `finally`
						await ctx.host.docker.compose.action(project, "stop", {
							services: stopped,
							onLine: (line) => ctx.log(line),
						});
					}
					ctx.step(idx.stop, "done");
				}

				ctx.step(idx.backup, "running");
				ctx.progress(0, LABELS.backup);
				const paths = [
					...p.volumes.map((v) => `/data/${v}`),
					...(p.projectDir ? ["/data/_project"] : []),
					...binds.map((b) => bindSnapshotPath(b.key)),
					...(dumped.length > 0 ? [DUMPS_DIR] : []),
				];
				if (paths.length === 0)
					throw new Error(
						dumpFailed.length > 0
							? dumpFailed.map((f) => f.message).join("; ")
							: "there is nothing to back up for this stack",
					);
				const out = await resticRun(
					setup,
					[
						"backup",
						"--host",
						"neo",
						"--tag",
						"neo",
						"--tag",
						stackTag(p.stack),
						"--tag",
						runTag(p.runId),
						...p.volumes.flatMap((v) => ["--tag", `volume:${v}`]),
						...p.unnamed.flatMap((v) => ["--tag", placeTag(v.name, v)]),
						...(p.projectDir ? ["--tag", "project"] : []),
						...binds.flatMap((b) => ["--tag", bindTag(b.key)]),
						...p.extraTags.flatMap((t) => ["--tag", t]),
						// what the snapshot holds beyond files: its dumps, and that the stack was stopped for the copy (B5)
						...dumped.flatMap((d) => ["--tag", dumpTag(d.service)]),
						...(stopping ? ["--tag", STOPPED_TAG] : []),
						// a share or drive mounted inside a bind mount is not part of it, and what an in-place restore kept aside is no part of the folder
						...(binds.length > 0
							? ["--one-file-system", `--exclude=${ASIDE_EXCLUDE}`]
							: []),
						...(p.projectDir
							? p.leftOut.map((key) => `--exclude=${projectPattern(key)}`)
							: []),
						...paths,
					],
					{
						json: true,
						signal: ctx.signal,
						mounts: [
							...p.volumes.map((v) => ({
								source: v,
								target: `/data/${v}`,
								readOnly: true,
								type: "volume" as const,
							})),
							...(p.projectDir
								? [
										{
											source: p.projectDir,
											target: "/data/_project",
											readOnly: true,
											type: "bind" as const,
										},
									]
								: []),
							...binds.map((b) => ({
								source: b.mount,
								target: bindSnapshotPath(b.key),
								readOnly: true,
								type: "bind" as const,
							})),
							...(dumped.length > 0 && staged
								? [
										{
											source: staged,
											target: DUMPS_DIR,
											readOnly: true,
											type: "bind" as const,
										},
									]
								: []),
						],
						onLine: (line) => {
							const percent = PERCENT.exec(line)?.[1];
							if (percent !== undefined)
								ctx.progress(
									Math.min(99, Number(percent) * 100),
									LABELS.backup,
								);
							else if (!line.startsWith("{")) ctx.log(line);
						},
					},
				);
				if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
				result = parseSummary(out.lines);
				ctx.step(idx.backup, "done");
			} catch (error) {
				failure = error;
			} finally {
				if (stopped.length > 0 && p.leaveStopped && !failure) {
					// the update that follows recreates the containers; a failed backup is the case that starts them again
					ctx.log(`${stopped.join(", ")} stay stopped for the update`);
					ctx.step(idx.start, "done");
				} else if (stopped.length > 0) {
					ctx.step(idx.start, "running");
					ctx.progress(null, LABELS.start);
					try {
						await ctx.host.docker.compose.action(project, "start", {
							services: stopped,
							onLine: (line) => ctx.log(line),
						});
						ctx.step(idx.start, "done");
					} catch (error) {
						ctx.step(idx.start, "failed");
						const text = `the stack did not start again: ${error instanceof Error ? error.message : String(error)}`;
						failure = failure
							? new Error(`${(failure as Error).message}; ${text}`)
							: new Error(
									`the backup was made (${result.snapshotId ?? "?"}), but ${text}`,
								);
					}
				}
				// the staged dumps are in the snapshot now (or the backup failed): the folder goes either way
				if (staged)
					await rm(staged, { recursive: true, force: true }).catch((error) =>
						ctx.log(
							`the staging folder could not be removed: ${String(error)}`,
						),
					);
			}
			if (failure) throw failure;
			// a dump that failed does not stop the files (they were backed up above and the retention below runs), but the run is
			// failed with the dump's own sentence (spec 8, item 17)
			// (the bind mounts that could not be taken come first, so that the dumps' own sentences still parse from the end)
			const sentences = [
				...p.failedBinds.map(
					(f) => `The bind mount ${f.source} was not backed up: ${f.message}`,
				),
				...dumpFailed.map((f) => f.message),
			];
			const dumpError =
				sentences.length > 0 ? new Error(sentences.join("; ")) : null;

			// ---- Retention: the snapshots of this stack that the policy does not keep go ----
			ctx.step(idx.retention, "running");
			ctx.progress(null, LABELS.retention);
			let note: string | null = null;
			let forgotten = 0;
			if (p.trigger === "pre-update") {
				ctx.log("no retention for a pre-update backup");
				ctx.step(idx.retention, "done");
				if (dumpError) throw dumpError;
				return {
					stack: p.stack,
					runId: p.runId,
					snapshotId: result.snapshotId,
					bytesAdded: result.bytesAdded,
					forgotten,
					note,
					dumps: dumped,
					parts: partsOf(p),
				};
			}
			try {
				// the safety copies of auto-update are not this clean-up's to forget
				const done = await cleanUpSnapshots({
					setup,
					db: deps.stack.db,
					tag: stackTag(p.stack),
					runs: "stacks",
					current: {
						runId: p.runId,
						snapshotId: result.snapshotId,
						trigger: p.trigger,
						good: dumpError === null,
					},
					policy: p.retention,
					zone: p.zone,
					now: deps.stack.clock(),
					before: { zone: p.zone, keepOldest: false },
					preUpdateTag: PRE_UPDATE_TAG,
					signal: ctx.signal,
				});
				forgotten = done.removed;
				ctx.log(`kept ${done.kept}, forgot ${forgotten}`);
			} catch (error) {
				// the backup itself succeeded: an old snapshot that stays is reported, not a failed backup
				note = `retention did not finish: ${error instanceof Error ? error.message : String(error)}`;
				ctx.log(note);
			}
			ctx.step(idx.retention, "done");
			if (dumpError) throw dumpError;
			// what a run could not take because it is not there is said with the run, not only in its log
			const said = [...p.gone.map(goneSentence), ...(note ? [note] : [])];
			note = said.length > 0 ? said.join("; ").slice(0, 500) : null;
			return {
				stack: p.stack,
				runId: p.runId,
				snapshotId: result.snapshotId,
				bytesAdded: result.bytesAdded,
				forgotten,
				note,
				dumps: dumped,
				parts: partsOf(p),
			};
		},
	});
}

export const volumeBackupJob = createVolumeBackupJob(() => envBackupJobDeps());

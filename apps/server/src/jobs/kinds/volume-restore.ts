import { mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
	BindKey,
	bindKey,
	bindSnapshotPath,
	bindTag,
	inPlaceRestoreProblem,
	NormalisedAbsolutePath,
	noControl,
	StackId,
	StackName,
	stackDataVolumeHash,
	VolumeName,
} from "@neo/shared";
import { z } from "zod";
import { checkBind, storedBinds } from "../../backups/docker/binds.js";
import {
	type BackupJobDeps,
	envBackupJobDeps,
	passwordOf,
} from "../../backups/docker/job-deps.js";
import {
	type ResticSetup,
	resticFailure,
	resticLabels,
	resticRun,
	resticSnapshot,
	stackTag,
} from "../../backups/docker/restic.js";
import { stillMounted, VolumeAt } from "../../backups/docker/unnamed.js";
import { ASIDE_EXCLUDE, ASIDE_SCRIPT } from "../../backups/folders/aside.js";
import { GIVE_TO_NEO_SCRIPT, HOST_MOUNT } from "../../backups/folders/jobs.js";
import {
	copyRoomProblem,
	restoreAreaProblem,
	spaceDepsOf,
} from "../../backups/space.js";
import { StackDataStore } from "../../stacks/data/store.js";
import { isRight, other } from "../../stacks/data/volumes.js";
import { composeProjectOf, stackLayout } from "../../stacks/layout.js";
import { StackStore } from "../../stacks/store.js";
import { defineJob } from "../service.js";
import { isNeoState } from "./volume-backup.js";

/** `yyyymmdd-HHMM` in the host zone: it names the copy and the aside folder, and is interpolated into a shell line. */
export const STAMP = /^[0-9]{8}-[0-9]{4}$/;

export const VolumeRestoreParams = z.object({
	stack: StackName,
	stackId: StackId,
	runId: z.string().min(1).max(64),
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	/** The snapshot to restore from (8 to 64 hex). */
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
	item: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("volume"), name: VolumeName }),
		z.object({ kind: z.literal("projectDir") }),
		/** B8: one bind mount of the stack, by its key. */
		z.object({ kind: z.literal("bind"), key: BindKey }),
	]),
	target: z.enum(["in-place", "copy"]),
	/**
	 * An unnamed volume: its name inside the snapshot, where that is another one than `item.name`, the volume it goes into now.
	 * `copyName` is the name of its copy (the random one is too long, and says nothing), `label` what it is called.
	 */
	from: VolumeName.optional(),
	copyName: VolumeName.optional(),
	label: z.string().max(4400).optional(),
	/** An unnamed volume in place: the containers that had `item.name` at its path when the restore was planned. */
	at: z.array(VolumeAt).max(20).optional(),
	/** The stack's project folder (the item `projectDir`); null for a volume. */
	projectDir: NormalisedAbsolutePath.nullable(),
	stamp: z.string().regex(STAMP),
	/** A bind mount: the folder the stack binds today (null: it does not bind it any more, so only a copy is possible). */
	bindSource: NormalisedAbsolutePath.nullable().default(null),
	/** A bind mount copy: the new folder of neo's restore area the copy goes into. */
	destDir: NormalisedAbsolutePath.nullable().default(null),
	/** Places no bind mount may lie in besides the fixed list: the repository's own share mount. */
	denied: z.array(NormalisedAbsolutePath).max(10).default([]),
});
export type VolumeRestoreParams = z.infer<typeof VolumeRestoreParams>;

const ASIDE = ".neo-before-restore-";

/** The shell line that moves the content of `/v` into `/v/.neo-before-restore-<stamp>`. Only the stamp (digits) is interpolated. */
export const asideScript = (stamp: string): string =>
	`set -e; d=/v/${ASIDE}${stamp}; mkdir "$d"; find /v -mindepth 1 -maxdepth 1 ! -name '${ASIDE}*' -exec mv {} "$d"/ \\;`;

/**
 * The copy of a bind mount of one file: restic restores it below `data/_bind/<key>`; this puts it at the top of the folder under its
 * own name (moved out of `data/` first, so that a file called `data` works). `sh -c SCRIPT sh <key> <name>`, nothing interpolated.
 */
export const BIND_FILE_SCRIPT = `set -e; cd /out; mv -- "data/_bind/$1" "./.neo-file-$1"; rmdir data/_bind data; mv -- "./.neo-file-$1" "./$2"`;

/**
 * Restores one item of a snapshot (4.4). A copy goes into a new volume `<volume>-restored-<stamp>` (or the folder
 * `<project folder>.restored-<stamp>`) and touches nothing else. In place stops the stack, moves what is there aside into
 * `.neo-before-restore-<stamp>` inside the volume (the owner removes it later), restores, and starts the stack again.
 *
 * A bind mount (B8) follows the rules of the host folders: a copy goes into a new folder of neo's restore area (never next to
 * the original, which neo may not write to); in place only a folder the stack still binds, that is not a system folder, holds no
 * other file system and that the backup took whole is restored over: its content is renamed into a hidden folder of the same
 * folder first (one bind mount, never a copy and delete across file systems), then restic writes the backup's content.
 */
export function createVolumeRestoreJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "volume.restore",
		params: VolumeRestoreParams,
		steps: (p) =>
			p.target === "in-place"
				? [
						"Check target",
						"Stop stack",
						"Move the current content aside",
						"Restore",
						"Start stack",
					]
				: ["Check target", "Restore"],
		target: (p) => p.stack,
		// the copy of a project folder is made next to the project folder, which the unit's sandbox keeps read-only
		readWritePaths: (p) =>
			p.item.kind === "projectDir" && p.projectDir && p.target === "copy"
				? [dirname(p.projectDir)]
				: [],
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const stackDeps = deps.stack;
			const row = new StackStore(stackDeps.db).byId(p.stackId);
			if (!row || row.name !== p.stack)
				throw new Error("the stack does not exist any more");
			const inPlace = p.target === "in-place";
			const bind = p.item.kind === "bind" ? p.item : null;
			const wanted = bind
				? bindSnapshotPath(bind.key)
				: p.item.kind === "volume"
					? `/data/${p.from ?? p.item.name}`
					: "/data/_project";
			// Docker would make a volume that is gone anew: an unnamed one must be there before anything is restored into it
			if (
				p.item.kind === "volume" &&
				inPlace &&
				(p.from || stackDataVolumeHash(p.item.name) !== null)
			) {
				const name = p.item.name;
				const there = (await ctx.host.docker.volumes()).find(
					(v) => v.name === name,
				);
				if (!there)
					throw new Error(
						`${p.at ? "the unnamed volume" : "the volume of"} ${p.label ?? name} changed while the restore was starting; nothing was touched, start it again`,
					);
				const data = new StackDataStore(stackDeps.db);
				const away = data.volumeNotHere(name);
				if (away) throw new Error(`${away}. Nothing was restored`);
				const placed = data.rows(p.stackId).find((r) => r.volume === name);
				// the app would not start on another one afterwards
				if (placed && !isRight(there, { path: placed.path, project: p.stack }))
					throw new Error(other({ name, project: p.stack }));
			}
			if (p.item.kind === "projectDir") {
				if (!p.projectDir) throw new Error("the stack has no project folder");
				if (isNeoState(p.projectDir))
					throw new Error(
						"the project folder is inside neod's own state, which is never restored over",
					);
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

			ctx.step(0, "running");
			ctx.progress(null, "Check target");
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal: ctx.signal,
			});
			if (probe.code !== 0)
				throw new Error(resticFailure(probe.lines, probe.code));
			// the snapshot must hold the item before anything is stopped or moved
			const listing = await resticRun(
				setup,
				["ls", p.snapshotId, wanted, "--json"],
				{
					readOnlyRepo: true,
					signal: ctx.signal,
				},
			);
			if (listing.code !== 0)
				throw new Error(resticFailure(listing.lines, listing.code));
			if (!listing.lines.some((l) => l.includes('"struct_type":"node"')))
				throw new Error("the snapshot holds nothing for that item");

			// a bind mount: what the backup holds, and where it may go. Everything is checked before anything is stopped or moved.
			let bindReal: string | null = null;
			let bindIsFile = false;
			if (bind) {
				const snap = await resticSnapshot(setup, p.snapshotId, {
					signal: ctx.signal,
				});
				if (!snap.tags.includes(stackTag(p.stack)))
					throw new Error("the backup does not belong to this stack");
				if (!snap.tags.includes(bindTag(bind.key)))
					throw new Error("the backup holds no such bind mount of this stack");
				// the node that is the bind mount itself says whether it was a folder or one file
				bindIsFile = listing.lines.some(
					(l) => l.includes('"struct_type":"node"') && isFileNodeAt(l, wanted),
				);
				if (inPlace) {
					const source = p.bindSource;
					if (!source)
						throw new Error(
							"the stack does not bind this folder any more; restore it as a copy",
						);
					if (bind.key !== bindKey(source))
						throw new Error(`${source} is not the bind mount of this backup`);
					if (
						!storedBinds(stackDeps.db, row.id).some((b) => b.source === source)
					)
						throw new Error(`${source} is not a bind mount of this stack`);
					const checked = await checkBind(source, {
						denied: p.denied,
						projectsRoot: stackDeps.roots.projects,
						...(deps.bindRoots ? { roots: deps.bindRoots } : {}),
					});
					if (checked.file || bindIsFile)
						throw new Error(
							`${source} is one file; it can only be restored as a copy`,
						);
					const problem = inPlaceRestoreProblem(source, p.denied);
					if (problem) throw new Error(`${source}: ${problem}`);
					// what the backup left out by pattern is not restored, so what is there for it must not be moved aside
					const left = snap.excludes?.find((e) => e !== ASIDE_EXCLUDE);
					if (left !== undefined)
						throw new Error(
							`The backup leaves out ${left}; it can only be restored as a copy`,
						);
					bindReal = checked.real;
				} else {
					if (!p.destDir)
						throw new Error("no folder for the copy of the bind mount");
					// the job does not trust the server's choice of folder: a copy is written below neo's restore area and nowhere else
					const outside = restoreAreaProblem(deps.restoredRoot, p.destDir);
					if (outside) throw new Error(outside);
					// and only where it fits beside the reserve, counted from what the backup holds (bind mounts are often the big data)
					const noRoom = await copyRoomProblem(
						spaceDepsOf(deps),
						setup,
						p.snapshotId,
						[wanted],
						p.destDir,
						ctx.signal,
					);
					if (noRoom) throw new Error(noRoom);
				}
			}
			ctx.step(0, "done");

			// where the restored files go: the existing volume or folder, or a new one
			let source: string;
			let type: "volume" | "bind";
			let made: string;
			if (bind) {
				type = "bind";
				source = inPlace ? (bindReal as string) : (p.destDir as string);
				made = inPlace ? (p.bindSource as string) : source;
				if (!inPlace) await mkdir(source, { recursive: true, mode: 0o700 });
			} else if (p.item.kind === "volume") {
				type = "volume";
				source = inPlace
					? p.item.name
					: (p.copyName ?? `${p.item.name}-restored-${p.stamp}`);
				made = source;
				if (!inPlace) {
					// also when the app's data lies on a data disk
					ctx.log(`The copy is the volume ${source}, on the system disk`);
					if (source.length > 64)
						throw new Error("the name of the copy would be too long");
					// Docker would answer as if it had made it, and the backup would go into what is there
					if ((await ctx.host.docker.volumes()).some((v) => v.name === source))
						throw new Error(`there is a volume ${source} already`);
					await ctx.host.docker.createVolume({
						name: source,
						driver: "local",
						options: {},
						labels: {
							"dev.neo.managed": "1",
							"dev.neo.restored-from": p.from ?? p.item.name,
						},
					});
				}
			} else {
				type = "bind";
				const dir = p.projectDir as string;
				source = inPlace ? dir : `${dir}.restored-${p.stamp}`;
				made = source;
				if (!inPlace) await mkdir(source, { recursive: false, mode: 0o750 });
			}

			const project = composeProjectOf(
				row.name,
				stackLayout(stackDeps.roots, row),
			);
			let stopped: string[] = [];
			let movedAside = false;
			let failure: unknown = null;
			try {
				const step = inPlace
					? { stop: 1, aside: 2, restore: 3, start: 4 }
					: { restore: 1 };
				if (inPlace) {
					ctx.step(1, "running");
					ctx.progress(null, "Stop stack");
					stopped = [
						...new Set(
							(await ctx.host.docker.containers({ project: row.name }))
								.filter((c) => c.state === "running" && c.service)
								.map((c) => c.service as string),
						),
					];
					if (stopped.length > 0)
						await ctx.host.docker.compose.action(project, "stop", {
							services: stopped,
							onLine: (line) => ctx.log(line),
						});
					ctx.step(1, "done");

					// a redeploy since the restore was planned leaves this volume behind, unused: asked right before anything is moved
					if (
						p.at &&
						p.item.kind === "volume" &&
						!stillMounted(
							row.name,
							await ctx.host.docker.containers({
								project: row.name,
								all: true,
							}),
							p.item.name,
							p.at,
						)
					)
						throw new Error(
							`${p.at ? "the unnamed volume" : "the volume of"} ${p.label ?? ""} changed while the restore was starting; nothing was touched, start it again`,
						);

					ctx.step(2, "running");
					ctx.progress(null, "Move the current content aside");
					if (bind) {
						// the folder's own script: refuses another file system inside, moves by rename inside the one bind mount
						const said: string[] = [];
						const moved = await ctx.host.docker.runOnce({
							image: p.image,
							entrypoint: "sh",
							args: ["-c", ASIDE_SCRIPT, "sh", p.stamp, p.bindSource as string],
							mounts: [
								{
									source,
									target: `${HOST_MOUNT}${p.bindSource}`,
									readOnly: false,
									type,
								},
							],
							network: "none",
							labels: resticLabels(ctx.id),
							onLine: (line) => {
								said.push(line);
								ctx.log(line);
							},
							signal: ctx.signal,
						});
						if (moved.code === 3)
							throw new Error(
								`${said.at(-1) ?? "This folder cannot be restored in place"}; restore it as a copy`,
							);
						if (moved.code !== 0)
							throw new Error(
								`the current content could not be moved aside (${said.at(-1) ?? `code ${moved.code}`})`,
							);
					} else {
						const moved = await ctx.host.docker.runOnce({
							image: p.image,
							entrypoint: "sh",
							args: ["-c", asideScript(p.stamp)],
							mounts: [{ source, target: "/v", readOnly: false, type }],
							network: "none",
							labels: resticLabels(ctx.id),
							onLine: (line) => ctx.log(line),
							signal: ctx.signal,
						});
						if (moved.code !== 0)
							throw new Error("the current content could not be moved aside");
					}
					ctx.step(2, "done");
					movedAside = true;
				}
				const at = inPlace ? step.restore : 1;
				ctx.step(at, "running");
				ctx.progress(null, "Restore");
				if (bind && !inPlace && bindIsFile) {
					// one file: restored below the copy's folder, then moved to the top of it under the file's own name
					const out = await resticRun(
						setup,
						["restore", p.snapshotId, "--target", "/out", "--include", wanted],
						{
							readOnlyRepo: true,
							signal: ctx.signal,
							mounts: [{ source, target: "/out", readOnly: false, type }],
							onLine: (line) => ctx.log(line),
						},
					);
					await giveToNeo(ctx, p.image, source);
					if (out.code !== 0)
						throw new Error(resticFailure(out.lines, out.code));
					const name = fileNameOf(p.bindSource, bind.key);
					const placed = await ctx.host.docker.runOnce({
						image: p.image,
						entrypoint: "sh",
						args: ["-c", BIND_FILE_SCRIPT, "sh", bind.key, name],
						mounts: [{ source, target: "/out", readOnly: false, type }],
						network: "none",
						labels: resticLabels(ctx.id),
						onLine: (line) => ctx.log(line),
					});
					if (placed.code !== 0)
						throw new Error("the restored file could not be put in place");
					made = `${source}/${name}`;
				} else {
					const out = await resticRun(
						setup,
						[
							"restore",
							p.snapshotId,
							"--target",
							"/restore",
							"--include",
							wanted,
						],
						{
							readOnlyRepo: true,
							signal: ctx.signal,
							mounts: [
								{ source, target: `/restore${wanted}`, readOnly: false, type },
							],
							onLine: (line) => ctx.log(line),
						},
					);
					// a copy in neo's restore area: whatever restic wrote as root becomes neo's, also after a failure
					if (bind && !inPlace) await giveToNeo(ctx, p.image, source);
					if (out.code !== 0)
						throw new Error(resticFailure(out.lines, out.code));
				}
				ctx.step(at, "done");
			} catch (error) {
				failure = error;
				// a restore that stops half way must say where the old content is
				if (movedAside && error instanceof Error)
					failure = new Error(
						// an unnamed volume by its place first: 64 characters alone tell the owner nothing
						`${error.message}; the previous content is kept in ${ASIDE}${p.stamp} inside ${p.label && !bind ? `the volume of ${p.label} (${made})` : made}`,
					);
			} finally {
				if (stopped.length > 0) {
					ctx.step(4, "running");
					try {
						await ctx.host.docker.compose.action(project, "start", {
							services: stopped,
							onLine: (line) => ctx.log(line),
						});
						ctx.step(4, "done");
					} catch (error) {
						ctx.step(4, "failed");
						const text = `the stack did not start again: ${error instanceof Error ? error.message : String(error)}`;
						failure = failure
							? new Error(`${(failure as Error).message}; ${text}`)
							: new Error(text);
					}
				}
			}
			if (failure) throw failure;
			return {
				stack: p.stack,
				runId: p.runId,
				snapshotId: p.snapshotId,
				restoredTo: made,
				keptAside: inPlace ? `${ASIDE}${p.stamp}` : null,
				...(bind
					? {
							bind: bind.key,
							bindSource: p.bindSource,
							keptAsideAll: inPlace ? [`${made}/${ASIDE}${p.stamp}`] : [],
						}
					: {}),
			};
		},
	});
}

/** restic's `ls --json` line for the node at `path`, and whether it is a file. */
function isFileNodeAt(line: string, path: string): boolean {
	try {
		const node = JSON.parse(line) as { path?: unknown; type?: unknown };
		return node.path === path && node.type === "file";
	} catch {
		return false;
	}
}

/** The name a restored single file gets in the copy: its own, else its key. Printable, no slash, not a dot name. */
function fileNameOf(source: string | null, key: string): string {
	const name = source ? basename(source) : "";
	return name !== "" &&
		name !== "." &&
		name !== ".." &&
		name.length <= 200 &&
		noControl(name) &&
		!name.includes("/")
		? name
		: key;
}

/** What a copy leaves behind for neo's user: owned by neo so Files can open and remove it, no devices, no setuid bits. */
async function giveToNeo(
	ctx: {
		id: string;
		host: { docker: ResticSetup["docker"] };
	},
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

export const volumeRestoreJob = createVolumeRestoreJob(() =>
	envBackupJobDeps(),
);

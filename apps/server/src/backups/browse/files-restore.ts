import { mkdir } from "node:fs/promises";
import {
	BackupItemId,
	bindKey,
	bindTag,
	HostFoldersConfig,
	inPlaceRestoreProblem,
	itemTag,
	NormalisedAbsolutePath,
	SnapshotSelectionPath,
	StackId,
	StackName,
	stackDataVolumeHash,
	VolumeName,
} from "@neo/shared";
import { z } from "zod";
import { isNeoState } from "../../jobs/kinds/volume-backup.js";
import { defineJob } from "../../jobs/service.js";
import { composeProjectOf, stackLayout } from "../../stacks/layout.js";
import { StackStore } from "../../stacks/store.js";
import { checkBind, storedBinds } from "../docker/binds.js";
import {
	type BackupJobDeps,
	envBackupJobDeps,
	passwordOf,
} from "../docker/job-deps.js";
import {
	type ResticSetup,
	resticFailure,
	resticLabels,
	resticRun,
	resticSnapshot,
} from "../docker/restic.js";
import { stillMounted, VolumeAt } from "../docker/unnamed.js";
import { ASIDE_EXCLUDE } from "../folders/aside.js";
import { GIVE_TO_NEO_SCRIPT } from "../folders/jobs.js";
import { checkHostFolder } from "../folders/paths.js";
import { ItemStore } from "../items/store.js";
import { copyRoomProblem, restoreAreaProblem, spaceDepsOf } from "../space.js";
import {
	bindKeyOfRoot,
	HOST_TREE,
	isSafeRelative,
	leaveProblem,
	STACK_PROJECT,
	STACK_TREE,
	stackRootOf,
} from "./access.js";
import { FILES_ASIDE_PREFIX, FILES_ASIDE_SCRIPT } from "./files-aside.js";
import { resticPattern } from "./restic-json.js";

// Restore of single files and folders picked in Browse (spec section 2): the job behind `restore` with `what: { kind: "paths" }`.
// As a copy the picked paths go into a new folder of neo's restore area (`/var/lib/neo/restored/<item>-<stamp>`, owned by neo, so Files
// opens it) and nothing that exists is touched. In place each picked path that exists now is first renamed into a hidden folder of
// the same folder or volume (`files-aside.ts`), then restic writes the backup's version over the same place. The server has planned
// it (`FilesRestore` below); this job plans it again from the item's facts, because what is mounted and what is written is decided here.

const STAMP = /^[0-9]{8}-[0-9]{4}(-[0-9]{1,3})?$/;

const Root = z.strictObject({
	/** `/host<folder>`, `/data/<volume>` or `/data/_project`: the part of the snapshot that is bound over live data. */
	snapshotRoot: z.string().min(2).max(4096),
	/** The picked paths in it, relative to the root. */
	rels: z.array(z.string().min(1).max(4000)).min(1).max(100),
	/** A bind mount of a stack (B8): the folder it is today; the job checks it again. */
	bindSource: NormalisedAbsolutePath.optional(),
	/** An unnamed volume: the one the service has at that path now, which is not the one the snapshot names; and what it is called. */
	volume: VolumeName.optional(),
	label: z.string().max(4400).optional(),
	at: z.array(VolumeAt).max(20).optional(),
});

export const FilesRestoreParams = z.strictObject({
	itemId: BackupItemId,
	/** The `backup_run` / `docker_backup_run` row this job reports into. */
	runId: z.string().min(1).max(64),
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
	kind: z.enum(["stack", "host-folders", "neo"]),
	target: z.enum(["copy", "in-place"]),
	/** Every picked path, as a path inside the snapshot. */
	paths: z.array(SnapshotSelectionPath).min(1).max(100),
	/** In place: where each picked path lies (the roots that are bound). Empty for a copy. */
	roots: z.array(Root).max(50),
	/** Places no host folder may lie in besides the fixed list: the repository's own share mount and neo's relocated folders. */
	denied: z.array(NormalisedAbsolutePath).max(40),
	/** A stack's name and id; `stop`: its running services stop while the files are replaced. */
	stack: z
		.strictObject({ name: StackName, id: StackId, stop: z.boolean() })
		.nullable(),
	stamp: z.string().regex(STAMP),
	/** A copy goes here (`/var/lib/neo/restored/<item>-<stamp>`). */
	destDir: NormalisedAbsolutePath.nullable(),
});
export type FilesRestoreParams = z.infer<typeof FilesRestoreParams>;

/** One root as the job mounts it. */
interface Mounted {
	snapshotRoot: string;
	rels: string[];
	/** The folder or volume name restic's container gets. */
	source: string;
	type: "volume" | "bind";
	/** An unnamed volume: the containers that had it at its path when the restore was planned. */
	at?: VolumeAt[] | undefined;
	/** What a person calls it in a message. */
	label: string;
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
	scratchDir: ctx.dir ?? deps.stack.tmpDir ?? "/tmp",
	password: passwordOf(deps),
	jobId: ctx.id,
});

export function createFilesRestoreJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "files.restore",
		params: FilesRestoreParams,
		steps: (p) =>
			p.target === "copy"
				? ["Check", "Restore"]
				: [
						"Check",
						...(p.stack?.stop ? ["Stop the stack"] : []),
						"Move the replaced files aside",
						"Restore",
						...(p.stack?.stop ? ["Start the stack"] : []),
					],
		target: (p) => p.stack?.name ?? p.itemId,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const inPlace = p.target === "in-place";
			const picked = new Set<string>(p.paths);

			ctx.step(0, "running");
			ctx.progress(null, "Check");
			// every picked path again, against the rule of its kind (a secret tree of neo, a denied host folder, a part that is not the item's)
			for (const path of p.paths) {
				const problem = leaveProblem(p.kind, path, p.denied);
				if (problem) throw new Error(`${path}: ${problem}`);
			}
			if (p.kind === "neo" && inPlace)
				throw new Error("neod is restored whole to replace it; pick a copy");

			// the roots, as they are mounted now
			const mounted: Mounted[] = [];
			if (inPlace) {
				if (p.roots.length === 0)
					throw new Error("nothing to restore in place");
				for (const root of p.roots) {
					for (const rel of root.rels) {
						if (!isSafeRelative(rel))
							throw new Error("a picked path is not a path below its folder");
						if (!picked.has(`${root.snapshotRoot}/${rel}`))
							throw new Error("a picked path does not belong to the request");
						if (rel.split("/")[0]?.startsWith(FILES_ASIDE_PREFIX))
							throw new Error(
								"a picked path lies in a folder of replaced files",
							);
					}
					if (p.kind === "host-folders") {
						if (!root.snapshotRoot.startsWith(`${HOST_TREE}/`))
							throw new Error("not a folder of this host");
						const path = root.snapshotRoot.slice(HOST_TREE.length);
						// over the live folders only where the item says so today
						const config = HostFoldersConfig.safeParse(
							new ItemStore(deps.stack.db).get(p.itemId)?.config,
						);
						if (
							!config.success ||
							!config.data.paths.some(
								(m) => path === m || path.startsWith(`${m}/`),
							)
						)
							throw new Error(
								`${path} is no longer part of this item; restore it as a copy`,
							);
						const source = await checkHostFolder(path, p.denied);
						const problem = inPlaceRestoreProblem(path, p.denied);
						if (problem) throw new Error(`${path}: ${problem}`);
						mounted.push({
							snapshotRoot: root.snapshotRoot,
							rels: root.rels,
							source,
							type: "bind",
							label: path,
						});
					} else if (p.kind === "stack") {
						if (!p.stack) throw new Error("the stack is missing");
						const row = new StackStore(deps.stack.db).byId(p.stack.id);
						if (!row || row.name !== p.stack.name)
							throw new Error("the stack does not exist any more");
						if (root.snapshotRoot === STACK_PROJECT) {
							const dir = stackLayout(deps.stack.roots, row).projectDir;
							if (isNeoState(dir))
								throw new Error(
									"the project folder is inside neod's own state, which is never restored over",
								);
							mounted.push({
								snapshotRoot: root.snapshotRoot,
								rels: root.rels,
								source: dir,
								type: "bind",
								label: "the project folder",
							});
						} else if (bindKeyOfRoot(root.snapshotRoot)) {
							// a bind mount: still one of the stack's switched folders, one a restore may write over, where it really leads
							const source = root.bindSource;
							const key = bindKeyOfRoot(root.snapshotRoot);
							if (!source || key !== bindKey(source))
								throw new Error("not a bind mount of the stack");
							if (
								!storedBinds(deps.stack.db, row.id).some(
									(b) => b.source === source,
								)
							)
								throw new Error(`${source} is not a bind mount of this stack`);
							const checked = await checkBind(source, {
								denied: p.denied,
								projectsRoot: deps.stack.roots.projects,
								...(deps.bindRoots ? { roots: deps.bindRoots } : {}),
							});
							if (checked.file)
								throw new Error(
									`${source} is one file; it can only be restored as a copy`,
								);
							const system = inPlaceRestoreProblem(source, p.denied);
							if (system) throw new Error(`${source}: ${system}`);
							mounted.push({
								snapshotRoot: root.snapshotRoot,
								rels: root.rels,
								source: checked.real,
								type: "bind",
								label: `the bind mount ${source}`,
							});
						} else {
							const name = root.snapshotRoot.slice(STACK_TREE.length + 1);
							if (
								!root.snapshotRoot.startsWith(`${STACK_TREE}/`) ||
								!VolumeName.safeParse(name).success
							)
								throw new Error("not a volume of the stack");
							// Docker would make a volume that is gone anew: an unnamed one must be there before files are moved in it
							const volume =
								root.volume ??
								(stackDataVolumeHash(name) === null ? undefined : name);
							if (
								volume &&
								!(await ctx.host.docker.volumes()).some(
									(v) => v.name === volume,
								)
							)
								throw new Error(
									`${root.label ?? name} changed while the restore was starting; nothing was touched, start it again`,
								);
							mounted.push({
								snapshotRoot: root.snapshotRoot,
								rels: root.rels,
								source: volume ?? name,
								type: "volume",
								label: root.label ?? `the volume ${name}`,
								at: root.at,
							});
						}
					} else throw new Error("neod is restored whole to replace it");
				}
			}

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
			const tag =
				p.kind === "stack" ? `stack:${p.stack?.name ?? ""}` : itemTag(p.itemId);
			if (!snap.tags.includes(tag))
				throw new Error("the backup does not belong to this item");
			// a bind mount's files only from a backup that holds that bind mount
			if (p.kind === "stack")
				for (const path of p.paths) {
					const key = bindKeyOfRoot(stackRootOf(path) ?? "");
					if (key && !snap.tags.includes(bindTag(key)))
						throw new Error(`${path} is not part of that backup`);
				}
			// what the backup left out by pattern is not restored, so what is there for it must not be moved aside
			const left = snap.excludes?.find((e) => e !== ASIDE_EXCLUDE);
			if (inPlace && p.kind === "host-folders" && left !== undefined)
				throw new Error(
					`The backup leaves out ${left}; it can only be restored as a copy`,
				);
			ctx.step(0, "done");

			const include = (paths: string[]) =>
				paths.flatMap((x) => ["--include", resticPattern(x)]);

			if (!inPlace) {
				if (!p.destDir) throw new Error("no folder for the copy");
				// a copy goes below neo's restore area, and only where the picked files fit beside the reserve (before anything is written)
				const outside = restoreAreaProblem(deps.restoredRoot, p.destDir);
				if (outside) throw new Error(outside);
				const noRoom = await copyRoomProblem(
					spaceDepsOf(deps),
					setup,
					p.snapshotId,
					p.paths,
					p.destDir,
					ctx.signal,
				);
				if (noRoom) throw new Error(noRoom);
				ctx.step(1, "running");
				ctx.progress(null, "Restore");
				await mkdir(p.destDir, { recursive: true, mode: 0o700 });
				const out = await resticRun(
					setup,
					["restore", p.snapshotId, "--target", "/out", ...include(p.paths)],
					{
						readOnlyRepo: true,
						signal: ctx.signal,
						mounts: [
							{
								source: p.destDir,
								target: "/out",
								readOnly: false,
								type: "bind" as const,
							},
						],
						onLine: (line) => ctx.log(line),
					},
				);
				// whatever restic wrote, root's files become neo's, also after a failure, so that they can be opened and removed
				await ctx.host.docker
					.runOnce({
						image: p.image,
						entrypoint: "sh",
						args: [
							"-c",
							GIVE_TO_NEO_SCRIPT,
							"sh",
							`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
						],
						mounts: [
							{
								source: p.destDir,
								target: "/out",
								readOnly: false,
								type: "bind" as const,
							},
						],
						network: "none",
						labels: resticLabels(ctx.id),
						onLine: () => {},
					})
					.catch(() => {});
				if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
				ctx.step(1, "done");
				return {
					itemId: p.itemId,
					runId: p.runId,
					snapshotId: p.snapshotId,
					restoredTo: p.destDir,
					keptAside: null,
					keptAsideAll: [] as string[],
				};
			}

			// in place
			const stop = p.stack?.stop === true;
			const at = {
				stop: 1,
				aside: stop ? 2 : 1,
				restore: stop ? 3 : 2,
				start: 4,
			};
			const stackRow = p.stack
				? new StackStore(deps.stack.db).byId(p.stack.id)
				: null;
			if (p.stack && (!stackRow || stackRow.name !== p.stack.name))
				throw new Error("the stack does not exist any more");
			const project = stackRow
				? composeProjectOf(
						stackRow.name,
						stackLayout(deps.stack.roots, stackRow),
					)
				: null;
			let stopped: string[] = [];
			let failure: unknown = null;
			const kept: string[] = [];
			try {
				if (stop && project) {
					ctx.step(at.stop, "running");
					ctx.progress(null, "Stop the stack");
					stopped = [
						...new Set(
							(await ctx.host.docker.containers({ project: p.stack?.name }))
								.filter((c) => c.state === "running" && c.service)
								.map((c) => c.service as string),
						),
					];
					if (stopped.length > 0)
						await ctx.host.docker.compose.action(project, "stop", {
							services: stopped,
							onLine: (line) => ctx.log(line),
						});
					ctx.step(at.stop, "done");
				}

				// a redeploy since the restore was planned leaves a volume behind, unused: asked right before anything is moved
				for (const root of mounted)
					if (
						p.stack &&
						root.at &&
						!stillMounted(
							p.stack.name,
							await ctx.host.docker.containers({
								project: p.stack.name,
								all: true,
							}),
							root.source,
							root.at,
						)
					)
						throw new Error(
							`${root.label} changed while the restore was starting; nothing was touched, start it again`,
						);

				ctx.step(at.aside, "running");
				ctx.progress(null, "Move the replaced files aside");
				for (const root of mounted) {
					const said: string[] = [];
					const moved = await ctx.host.docker.runOnce({
						image: p.image,
						entrypoint: "sh",
						args: ["-c", FILES_ASIDE_SCRIPT, "sh", p.stamp, ...root.rels],
						// one bind and nothing else: the move is a rename inside it, never a copy and a delete
						mounts: [
							{
								source: root.source,
								target: "/v",
								readOnly: false,
								type: root.type,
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
					// a refused or failed script has put back everything of this root: what was moved aside before is in the earlier roots
					const before =
						kept.length > 0
							? `; what was moved aside before is in ${kept.join(", ")}`
							: "";
					if (moved.code === 3)
						throw new Error(
							`${said.at(-1) ?? "These files cannot be restored in place"}; restore them as a copy${before}`,
						);
					if (moved.code !== 0)
						throw new Error(
							`the replaced files could not be moved aside (${said.at(-1) ?? `code ${moved.code}`}); nothing was changed in ${root.label}${before}`,
						);
					kept.push(`${FILES_ASIDE_PREFIX}${p.stamp} in ${root.label}`);
				}
				ctx.step(at.aside, "done");

				ctx.step(at.restore, "running");
				ctx.progress(null, "Restore");
				const out = await resticRun(
					setup,
					[
						"restore",
						p.snapshotId,
						"--target",
						"/restore",
						...include(
							mounted.flatMap((r) =>
								r.rels.map((x) => `${r.snapshotRoot}/${x}`),
							),
						),
					],
					{
						readOnlyRepo: true,
						signal: ctx.signal,
						mounts: mounted.map((r) => ({
							source: r.source,
							target: `/restore${r.snapshotRoot}`,
							readOnly: false,
							type: r.type,
						})),
						onLine: (line) => ctx.log(line),
					},
				);
				if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
				ctx.step(at.restore, "done");
			} catch (error) {
				failure =
					kept.length > 0 &&
					error instanceof Error &&
					!error.message.includes(FILES_ASIDE_PREFIX)
						? new Error(
								`${error.message}; the replaced files are kept in ${kept.join(", ")}`,
							)
						: error;
			} finally {
				if (stopped.length > 0 && project) {
					ctx.step(at.start, "running");
					try {
						await ctx.host.docker.compose.action(project, "start", {
							services: stopped,
							onLine: (line) => ctx.log(line),
						});
						ctx.step(at.start, "done");
					} catch (error) {
						ctx.step(at.start, "failed");
						const text = `the stack did not start again: ${error instanceof Error ? error.message : String(error)}`;
						failure = failure
							? new Error(`${(failure as Error).message}; ${text}`)
							: new Error(text);
					}
				}
			}
			if (failure) throw failure;
			return {
				itemId: p.itemId,
				runId: p.runId,
				snapshotId: p.snapshotId,
				restoredTo: mounted.map((r) => r.label).join(", "),
				keptAside: `${FILES_ASIDE_PREFIX}${p.stamp}`,
				keptAsideAll: kept,
			};
		},
	});
}

export const filesRestoreJob = createFilesRestoreJob(() => envBackupJobDeps());

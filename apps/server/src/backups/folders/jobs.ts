import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	BackupItemId,
	excludesFor,
	HostFolderExclude,
	HostFolderPath,
	inPlaceRestoreProblem,
	itemTag,
	NormalisedAbsolutePath,
	RetentionPolicy,
} from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../../jobs/service.js";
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
import { copyRoomProblem, restoreAreaProblem, spaceDepsOf } from "../space.js";
import { ASIDE_EXCLUDE, ASIDE_PREFIX, ASIDE_SCRIPT } from "./aside.js";
import { checkHostFolder, withoutNested } from "./paths.js";

// Backup and restore of folders of this host (B1). restic runs in the pinned container as root with each folder bind-mounted at
// `/host<path>` (read-only for a backup), so a snapshot's paths are the host's own paths below `/host`. The server has checked the
// paths before it started the job; the job checks them again (`checkHostFolder`), because what is mounted is decided here.

/** Where a snapshot's paths start inside the container. */
export const HOST_MOUNT = "/host";

const Trigger = z.enum(["manual", "scheduled"]);

const CommonParams = {
	itemId: BackupItemId,
	/** The `backup_run` row this job reports into. */
	runId: z.string().min(1).max(64),
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	/** Places no folder may lead into besides the fixed list: the repository's own share mount and neo's relocated folders. */
	denied: z.array(NormalisedAbsolutePath).max(40),
};

/** The server's zone, for the clean-up. */
const Zone = z.string().max(80).optional();

export const FolderBackupParams = z.object({
	...CommonParams,
	paths: z.array(HostFolderPath).min(1).max(50),
	excludes: z.array(HostFolderExclude).max(100),
	retention: RetentionPolicy,
	zone: Zone,
	trigger: Trigger,
});
export type FolderBackupParams = z.infer<typeof FolderBackupParams>;

const STAMP = /^[0-9]{8}-[0-9]{4}$/;

export const FolderRestoreParams = z.object({
	...CommonParams,
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
	/** The host folders to restore (those of the snapshot that are still allowed). */
	paths: z.array(HostFolderPath).min(1).max(50),
	target: z.enum(["copy", "in-place"]),
	/** `/var/lib/neo/restored/<item>-<stamp>`: the copy goes here; in place, the old content goes to `before/` inside it. */
	destDir: NormalisedAbsolutePath,
	stamp: z.string().regex(STAMP),
});
export type FolderRestoreParams = z.infer<typeof FolderRestoreParams>;

const PERCENT = /"percent_done":\s*([0-9.]+)/;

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

/** `total_bytes_processed` of restic's backup summary, the size of what the snapshot covers. */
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

/** Backs up the folders of one item as one snapshot tagged `item:<id>`, then applies the item's retention to its series. */
export function createFolderBackupJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "folder.backup",
		params: FolderBackupParams,
		steps: () => ["Check folders", "Back up", "Retention"],
		target: (p) => p.itemId,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			ctx.step(0, "running");
			ctx.progress(null, "Check folders");
			ctx.log(`${p.trigger} backup of ${p.itemId}`);
			// What is mounted is decided here: every path again, and the real place it leads to.
			const mounts: { path: string; source: string }[] = [];
			for (const path of withoutNested(p.paths))
				mounts.push({ path, source: await checkHostFolder(path, p.denied) });
			const setup = setupOf(ctx, deps, p);
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal: ctx.signal,
			});
			if (probe.code !== 0)
				throw new Error(resticFailure(probe.lines, probe.code));
			ctx.step(0, "done");

			ctx.step(1, "running");
			ctx.progress(0, "Back up");
			const left = [
				...new Set(mounts.flatMap((m) => excludesFor(m.path, p.denied))),
			];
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
					// a share or drive mounted inside a folder is not part of it
					"--one-file-system",
					...left.map((d) => `--exclude=${HOST_MOUNT}${d}`),
					...p.excludes.map((e) => `--exclude=${e}`),
					// what an in-place restore moved aside is no part of the folder
					`--exclude=${ASIDE_EXCLUDE}`,
					...mounts.map((m) => `${HOST_MOUNT}${m.path}`),
				],
				{
					json: true,
					signal: ctx.signal,
					mounts: mounts.map((m) => ({
						source: m.source,
						target: `${HOST_MOUNT}${m.path}`,
						readOnly: true,
						type: "bind" as const,
					})),
					onLine: (line) => {
						const percent = PERCENT.exec(line)?.[1];
						if (percent !== undefined)
							ctx.progress(Math.min(99, Number(percent) * 100), "Back up");
						else if (!line.startsWith("{")) ctx.log(line);
					},
				},
			);
			if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
			const summary = parseSummary(out.lines);
			const bytes = parseProcessed(out.lines);
			ctx.step(1, "done");

			ctx.step(2, "running");
			ctx.progress(null, "Retention");
			let note: string | null = null;
			try {
				await cleanUpItemSnapshots({
					setup,
					db: deps.stack.db,
					itemId: p.itemId,
					runId: p.runId,
					snapshotId: summary.snapshotId,
					trigger: p.trigger,
					good: true,
					retention: p.retention,
					zone: p.zone,
					now: deps.stack.clock(),
					signal: ctx.signal,
				});
			} catch (error) {
				// the backup itself succeeded: an old snapshot that stays is reported, not a failed backup
				note = `retention did not finish: ${error instanceof Error ? error.message : String(error)}`;
				ctx.log(note);
			}
			ctx.step(2, "done");
			return {
				itemId: p.itemId,
				runId: p.runId,
				snapshotId: summary.snapshotId,
				bytesAdded: summary.bytesAdded,
				bytes,
				note,
			};
		},
	});
}

/** What a snapshot may have left out for the folder still to be restored in place: only what an earlier in-place restore kept aside. */
const allowedExclude = (pattern: string): boolean => pattern === ASIDE_EXCLUDE;

/** What a copy leaves behind for neo's user: no devices or sockets, no setuid bits, owned by neo so Files can open and remove it. */
export const GIVE_TO_NEO_SCRIPT =
	'find /out \\( -type b -o -type c -o -type p -o -type s \\) -delete; chmod -R u-s,g-s /out; chown -R -h -- "$1" /out; chmod -R u+rwX /out';

/**
 * Restores folders of a snapshot. As a copy they go into a new folder of neo's restore area, owned by neo (open them in Files). In
 * place the current content of each folder is first renamed into a hidden folder of the folder itself (`aside.ts`), then the
 * snapshot's content is written over the folder by restic (as root, with the owners and modes of the snapshot). A folder is only
 * restored in place when that cannot touch anything the backup does not hold: not a system folder, no place a backup never reads
 * inside, no mount point of another file system inside, nothing left out by patterns. Anything else is refused before a thing moves
 * (the owner restores it as a copy), and a move that fails puts back what it moved and stops before restic writes.
 */
export function createFolderRestoreJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "folder.restore",
		params: FolderRestoreParams,
		steps: (p) =>
			p.target === "in-place"
				? ["Check folders", "Move the current content aside", "Restore"]
				: ["Check folders", "Restore"],
		target: (p) => p.itemId,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const inPlace = p.target === "in-place";
			ctx.step(0, "running");
			ctx.progress(null, "Check folders");
			const roots: { path: string; source: string }[] = [];
			for (const path of withoutNested(p.paths)) {
				roots.push({ path, source: await checkHostFolder(path, p.denied) });
				// the job does not trust the server's check: a folder that cannot be restored in place safely is refused here too
				const problem = inPlace ? inPlaceRestoreProblem(path, p.denied) : null;
				if (problem) throw new Error(`${path}: ${problem}`);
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
			if (!snap.tags.includes(itemTag(p.itemId)))
				throw new Error("the backup does not belong to this item");
			// what the backup left out by pattern is not restored, so what is there for it must not be moved
			const left = snap.excludes?.find((e) => !allowedExclude(e));
			if (inPlace && left !== undefined)
				throw new Error(
					`The backup leaves out ${left}; it can only be restored as a copy`,
				);
			if (!inPlace) {
				// a copy goes below neo's restore area, and only where it fits beside the reserve: nothing is written before this
				const outside = restoreAreaProblem(deps.restoredRoot, p.destDir);
				if (outside) throw new Error(outside);
				const noRoom = await copyRoomProblem(
					spaceDepsOf(deps),
					setup,
					p.snapshotId,
					roots.map((r) => `${HOST_MOUNT}${r.path}`),
					p.destDir,
					ctx.signal,
				);
				if (noRoom) throw new Error(noRoom);
			}
			ctx.step(0, "done");

			if (!inPlace) await mkdir(p.destDir, { recursive: true, mode: 0o700 });
			const asideOf = (path: string) => join(path, `${ASIDE_PREFIX}${p.stamp}`);
			let movedAside = false;
			let asideRunning = false;
			try {
				if (inPlace) {
					ctx.step(1, "running");
					ctx.progress(null, "Move the current content aside");
					const said: string[] = [];
					asideRunning = true;
					const moved = await ctx.host.docker.runOnce({
						image: p.image,
						entrypoint: "sh",
						args: [
							"-c",
							ASIDE_SCRIPT,
							"sh",
							p.stamp,
							...roots.map((r) => r.path),
						],
						// one bind mount per folder and nothing else: the move is a rename inside it, never a copy and a delete
						mounts: roots.map((r) => ({
							source: r.source,
							target: `${HOST_MOUNT}${r.path}`,
							readOnly: false,
							type: "bind" as const,
						})),
						network: "none",
						labels: resticLabels(ctx.id),
						onLine: (line) => {
							said.push(line);
							ctx.log(line);
						},
						signal: ctx.signal,
					});
					asideRunning = false;
					if (moved.code === 3)
						throw new Error(
							`${said.at(-1) ?? "A folder cannot be restored in place"}; restore it as a copy`,
						);
					if (moved.code !== 0) {
						// the script prints a line for every entry it could not put back, after the line that says why it stopped
						const stuck = said.filter((l) =>
							l.startsWith("could not put back"),
						);
						const why =
							said.filter((l) => !l.startsWith("could not put back")).at(-1) ??
							`code ${moved.code}`;
						throw new Error(
							stuck.length > 0
								? `the current content could not be moved aside (${why}) and could not all be put back (${stuck.join("; ")}); what moved is in ${roots.map((r) => asideOf(r.path)).join(", ")}`
								: `the current content could not be moved aside (${why}); nothing was changed`,
						);
					}
					movedAside = true;
					ctx.step(1, "done");
				}
				const at = inPlace ? 2 : 1;
				ctx.step(at, "running");
				ctx.progress(null, "Restore");
				const include = roots.flatMap((r) => [
					"--include",
					`${HOST_MOUNT}${r.path}`,
				]);
				const out = inPlace
					? await resticRun(
							setup,
							["restore", p.snapshotId, "--target", "/restore", ...include],
							{
								readOnlyRepo: true,
								signal: ctx.signal,
								mounts: roots.map((r) => ({
									source: r.source,
									target: `/restore${HOST_MOUNT}${r.path}`,
									readOnly: false,
									type: "bind" as const,
								})),
								onLine: (line) => ctx.log(line),
							},
						)
					: await resticRun(
							setup,
							["restore", p.snapshotId, "--target", "/out", ...include],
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
				if (!inPlace)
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
				ctx.step(at, "done");
			} catch (error) {
				// the move aside was cut off (the job was cancelled while it ran): entries may sit in the hidden folders already
				if (asideRunning && error instanceof Error)
					throw new Error(
						`${error.message}; some of the current content may already be in ${roots.map((r) => asideOf(r.path)).join(", ")}`,
					);
				// a restore that stops half way must say where the old content is
				if (movedAside && error instanceof Error)
					throw new Error(
						`${error.message}; the previous content is kept in ${roots.map((r) => asideOf(r.path)).join(", ")}`,
					);
				throw error;
			}
			const first = roots[0]?.path ?? p.destDir;
			return {
				itemId: p.itemId,
				runId: p.runId,
				snapshotId: p.snapshotId,
				restoredTo: inPlace ? first : p.destDir,
				keptAside: inPlace ? asideOf(first) : null,
				keptAsideAll: inPlace ? roots.map((r) => asideOf(r.path)) : [],
			};
		},
	});
}

export const folderBackupJob = createFolderBackupJob(() => envBackupJobDeps());
export const folderRestoreJob = createFolderRestoreJob(() =>
	envBackupJobDeps(),
);

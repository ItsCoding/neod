import { chmod, copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
	BackupItemId,
	itemTag,
	NeoError,
	NormalisedAbsolutePath,
	RetentionPolicy,
} from "@neo/shared";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { backupDatabaseCopy } from "../../autoupdate/db-copy.js";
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
	resticRun,
} from "../docker/restic.js";
import {
	APART_TAG,
	backUpConversations,
	cleanUpConversations,
	holdsConversations,
	SOME_TAG,
} from "./conversations-stream.js";
import {
	type Conversations,
	MEMORY_MOUNT,
	type NeoSelfPaths,
	SELF_MOUNTS,
	SelfMountId,
	stagingBaseOf,
} from "./paths.js";

// The backup of neo itself (milestone B2): an online copy of the database, the vault key and neo's configuration go into a private
// staging folder; the restic container reads that folder and neo's own folders, all read-only, and writes one snapshot tagged
// `item:neo`. The staging folder is removed when the run ends, however it ends.

/** Every staged run lives in `<staging root>/neo-self/<run id>`; the job removes exactly such a folder and nothing else. */
const STAGED_RUN = /^\/.+\/neo-self\/[0-9a-f-]{36}$/;

const Trigger = z.enum(["manual", "scheduled"]);

export const NeoBackupParams = z.strictObject({
	itemId: BackupItemId,
	/** The `backup_run` row this job reports into. */
	runId: z.string().min(1).max(64),
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	/** The run's staging folder; removed at the end. */
	staged: NormalisedAbsolutePath.refine((p) => STAGED_RUN.test(p), {
		message: "not a staging folder of a run",
	}),
	/** The folders the container reads, by mount id: which mount each is is decided here, not by the caller. */
	sources: z
		.array(z.strictObject({ id: SelfMountId, source: NormalisedAbsolutePath }))
		.min(2)
		.max(20),
	retention: RetentionPolicy,
	/** The server's zone, for the clean-up. */
	zone: z.string().max(80).optional(),
	trigger: Trigger,
	/** A file that must be there, before and after, for the folder of Memory's conversations to count (a NAS). */
	conversationsMark: NormalisedAbsolutePath.optional(),
	/** The conversations could not be read when the run was made ready. */
	conversationsMissing: z.boolean().optional(),
	/** The folder holds only a part of them. */
	conversationsPartial: z.boolean().optional(),
});
export type NeoBackupParams = z.infer<typeof NeoBackupParams>;

const PERCENT = /"percent_done":\s*([0-9.]+)/;

/** The note of a run without Memory's conversations: the run does not count as complete. */
export const NO_CONVERSATIONS =
	"The conversations of Memory are not in this backup: neod could not read them (the NAS share is not there or refuses it, or a restore is still being finished), or the repository did not take them. The newest backup that has them is kept.";
/** The same for a run that has a part of them. */
export const SOME_CONVERSATIONS =
	"Not all conversations of Memory are in this backup: neod could not read some of them, or some are elsewhere while a move or a restore is unfinished. The newest backup that has all of them is kept.";

/** `total_bytes_processed` of restic's backup summary: the size of what the snapshot covers. */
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

export const setupOf = (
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

/** Backs up neo: one snapshot tagged `item:neo`, then the item's retention over its series. */
export function createNeoBackupJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "neo.backup",
		params: NeoBackupParams,
		steps: () => ["Check", "Back up", "Retention"],
		target: (p) => p.itemId,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			try {
				ctx.step(0, "running");
				ctx.progress(null, "Check");
				ctx.log(`${p.trigger} backup of neod`);
				const byId = new Map(p.sources.map((s) => [s.id, s.source]));
				if (byId.size !== p.sources.length)
					throw new Error("a folder is listed twice");
				for (const mount of SELF_MOUNTS) {
					const source = byId.get(mount.id);
					if (!source) {
						if (mount.required) throw new Error(`${mount.id} is missing`);
						continue;
					}
					// what is staged for this run is read from the run's own folder, nothing else
					if (mount.from === "staged" && source !== join(p.staged, mount.id))
						throw new Error(`${mount.id} is not in the staging folder`);
				}
				let missing = p.conversationsMissing === true;
				let partial = p.conversationsPartial === true;
				// on a NAS (it has a mark): neod reads them itself, and they go into the repository on their own
				const share =
					p.conversationsMark === undefined
						? undefined
						: byId.get(MEMORY_MOUNT);
				if (share !== undefined) byId.delete(MEMORY_MOUNT);
				const mounts = SELF_MOUNTS.filter((m) => byId.has(m.id)).map((m) => ({
					target: m.target,
					source: byId.get(m.id) as string,
				}));
				const setup = setupOf(ctx, deps, p);
				const probe = await resticRun(setup, ["cat", "config"], {
					readOnlyRepo: true,
					signal: ctx.signal,
				});
				if (probe.code !== 0)
					throw new Error(resticFailure(probe.lines, probe.code));
				ctx.step(0, "done");

				ctx.step(1, "running");
				let apart = false;
				if (share !== undefined && p.conversationsMark !== undefined) {
					ctx.progress(null, "Back up the conversations of Memory");
					const outcome = await backUpConversations({
						setup: { ...setup, docker: ctx.host.docker },
						from: share,
						mark: p.conversationsMark,
						runId: p.runId,
						signal: ctx.signal,
						log: (line) => ctx.log(line),
					});
					apart = outcome !== "none";
					missing ||= outcome === "none";
					partial ||= outcome === "some";
				}
				ctx.progress(0, "Back up");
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
						...(apart ? ["--tag", APART_TAG] : []),
						...(partial && !missing ? ["--tag", SOME_TAG] : []),
						// a share or drive mounted inside a folder is not part of it
						"--one-file-system",
						...mounts.map((m) => m.target),
					],
					{
						json: true,
						signal: ctx.signal,
						mounts: mounts.map((m) => ({
							source: m.source,
							target: m.target,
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
				const lacking = missing
					? NO_CONVERSATIONS
					: partial
						? SOME_CONVERSATIONS
						: null;
				let note = lacking;
				if (lacking) ctx.log(lacking);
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
						// a run that lacks them: the newest one that has them stays, however old it gets
						...(lacking ? { keepNewest: holdsConversations } : {}),
					});
					await cleanUpConversations(setup, itemTag(p.itemId), ctx.signal);
				} catch (error) {
					// the backup itself succeeded: an old snapshot that stays is reported, not a failed backup
					const unfinished = `retention did not finish: ${error instanceof Error ? error.message : String(error)}`;
					ctx.log(unfinished);
					note = lacking ? `${lacking} ${unfinished}` : unfinished;
				}
				ctx.step(2, "done");
				return {
					itemId: p.itemId,
					runId: p.runId,
					snapshotId: summary.snapshotId,
					bytesAdded: summary.bytesAdded,
					bytes,
					note,
					...(lacking ? { warnings: 1 } : {}),
				};
			} finally {
				await rm(p.staged, { recursive: true, force: true }).catch((error) =>
					ctx.log(`the staging folder could not be removed: ${String(error)}`),
				);
			}
		},
	});
}

export const neoBackupJob = createNeoBackupJob(() => envBackupJobDeps());

// ---- what the server stages before it starts the job ----

export interface StagingDeps {
	paths: NeoSelfPaths;
	/** Where Memory's conversations are; null: none are stored. Throws when they cannot be read now. */
	conversations?: () => Promise<Conversations | null>;
	/** The database to copy (online, consistent while neo writes). */
	db: Pick<Database, "backup">;
}

const exists = async (path: string): Promise<boolean> =>
	stat(path).then(
		() => true,
		() => false,
	);

/** A file copied with mode 0600 (the key and the configuration are secrets). */
async function copySecret(from: string, to: string): Promise<void> {
	await copyFile(from, to);
	await chmod(to, 0o600);
}

/**
 * Makes the run's staging folder (0700, below `<staging root>/neo-self/`): the database copy in `database/`, the vault key (and
 * its recovery blob, which belongs to it) in `vault-key/`, neo's configuration file in `config/`. Returns the folder and the
 * sources of the job. Removes what it made when anything fails.
 */
export async function prepareStaging(
	runId: string,
	deps: StagingDeps,
): Promise<{
	staged: string;
	sources: { id: string; source: string }[];
	conversationsMark?: string;
	conversationsMissing?: true;
	conversationsPartial?: true;
}> {
	const base = stagingBaseOf(deps.paths.stagingRoot);
	const staged = join(base, runId);
	await mkdir(base, { recursive: true, mode: 0o700 });
	await chmod(base, 0o700);
	await mkdir(staged, { mode: 0o700 });
	try {
		const sources: { id: string; source: string }[] = [];
		const stagedDir = async (id: string): Promise<string> => {
			const dir = join(staged, id);
			await mkdir(dir, { mode: 0o700 });
			return dir;
		};
		// the database: SQLite's own online backup, mode 0600 in a 0700 folder, named neo.db
		const database = await stagedDir("database");
		await backupDatabaseCopy(deps.db, database, "neo");
		sources.push({ id: "database", source: database });
		// the vault key: without it the sealed secrets of a restored database cannot be opened
		if (!(await exists(deps.paths.secretKey)))
			throw new NeoError(
				"UNAVAILABLE",
				"The vault key file is missing, so a backup of neod would be of little use; nothing was backed up",
			);
		const vault = await stagedDir("vault-key");
		await copySecret(deps.paths.secretKey, join(vault, "secret.key"));
		const recovery = `${deps.paths.secretKey}.recovery`;
		if (await exists(recovery))
			await copySecret(recovery, join(vault, basename(recovery)));
		sources.push({ id: "vault-key", source: vault });
		// neo's configuration file, when this process may read it
		if (await exists(deps.paths.envFile)) {
			const config = await stagedDir("config");
			try {
				await copySecret(deps.paths.envFile, join(config, "neo.env"));
				sources.push({ id: "config", source: config });
			} catch {
				await rm(config, { recursive: true, force: true });
			}
		}
		// neo's own folders, when they exist on this host
		for (const mount of SELF_MOUNTS) {
			if (mount.from === "staged" || mount.id === MEMORY_MOUNT) continue;
			const source = deps.paths[mount.from];
			if (await exists(source)) sources.push({ id: mount.id, source });
		}
		// Memory's conversations, from where they are: the database still backs up when they cannot be read
		let found: Conversations | null = null;
		let missing = false;
		try {
			found = (await deps.conversations?.()) ?? null;
			if (found) {
				missing = !(await exists(found.dir));
				if (!missing) sources.push({ id: MEMORY_MOUNT, source: found.dir });
			}
		} catch {
			missing = true;
		}
		return {
			staged,
			sources,
			...(found?.mark && !missing ? { conversationsMark: found.mark } : {}),
			...(missing ? { conversationsMissing: true as const } : {}),
			...(found?.partial && !missing
				? { conversationsPartial: true as const }
				: {}),
		};
	} catch (error) {
		await rm(staged, { recursive: true, force: true });
		throw error;
	}
}

/** Removes staging folders that no run owns any more (a crash between staging and the end of a run). Older than `maxAgeMs`. */
export async function sweepStaging(
	stagingRoot: string,
	now: number,
	maxAgeMs: number,
	keep: ReadonlySet<string> = new Set(),
): Promise<string[]> {
	const base = stagingBaseOf(stagingRoot);
	const removed: string[] = [];
	for (const name of await readdir(base).catch(() => [] as string[])) {
		if (keep.has(name)) continue;
		const path = join(base, name);
		const info = await stat(path).catch(() => null);
		if (!info?.isDirectory() || now - info.mtimeMs < maxAgeMs) continue;
		await rm(path, { recursive: true, force: true });
		removed.push(name);
	}
	return removed;
}

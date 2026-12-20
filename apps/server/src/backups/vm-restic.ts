import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import { NeoError, NormalisedAbsolutePath } from "@neo/shared";
import { z } from "zod";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import {
	parseSummary,
	type ResticSetup,
	resticFailure,
	resticLabels,
	resticRun,
} from "./docker/restic.js";

// VM backups and disk exports in the restic repository of the Docker backups (state encryption, E2 task 7): the same image,
// the same repository password (the vault's `backups/docker/password`) and the same folder on the NAS share. A job copies
// the disks and the manifest into a staging folder of its own (neo's state, which is the encrypted volume while the state
// lock is configured), hands that folder to restic read-only, and removes it. The NAS then holds nothing readable: no
// qcow2 image, no machine name, only restic's encrypted packs.

/** Where a backup's staging folder is mounted into the restic container. */
export const VM_SOURCE = "/vm";
/** Where a restore's target folder is mounted (restic puts the original paths below it: `/out/vm/...`). */
export const RESTORE_TARGET = "/out";
/** The folder inside a restored snapshot that holds the backup (what `VM_SOURCE` was). */
export const RESTORED_SUBDIR = "vm";

export const vmTag = (uuid: string): string => `vm:${uuid}`;
export const backupTag = (id: string): string => `backup:${id}`;
export const exportTag = (uuid: string): string => `export:${uuid}`;

/** What a job needs to find the repository (the password is read from the vault by the job itself). */
export const ResticRepoParams = z.object({
	/** `/mnt/neo/<share>/<folder>`, made and confined by the server. */
	repoDir: NormalisedAbsolutePath,
	/** `repo@sha256:<digest>` of the restic image. */
	image: z.string().min(3).max(300),
});
export type ResticRepoParams = z.infer<typeof ResticRepoParams>;

/** A restic snapshot id as restic prints it (full: 64 hex; short: 8). Anything else never reaches an argument list. */
export const SNAPSHOT_ID = /^[0-9a-f]{8,64}$/;

/** What the server asks of the Docker backup service: where the repository is, and forgetting snapshots. */
export interface VmResticPort {
	/** The repository the VM backups and exports go to, or the reason there is none yet. */
	repo(): Promise<
		| ({ ok: true; mount: string } & ResticRepoParams)
		| {
				ok: false;
				reason: string;
				/** The repository was set up (made and initialised) but cannot be used now; false: it was never set up. */
				configured?: boolean;
		  }
	>;
	/** The repository password (the vault's), for the server to hand to a job in a file; never in a parameter. */
	password(): Promise<string>;
	/** Forgets snapshots (the space comes back at the next `backup.maintain`). */
	forget(ids: string[], repo: ResticRepoParams): Promise<void>;
	/** The snapshots of one machine (tag `vm:<uuid>`), for the retention that finds the ones no backup row owns. */
	snapshots(
		uuid: string,
		repo: ResticRepoParams,
	): Promise<{ id: string; time: number; tags: string[] }[]>;
	/** The text of one small file of a snapshot (`restic dump`): the manifest, to look at a backup before restoring it. */
	dump(
		snapshotId: string,
		path: string,
		repo: ResticRepoParams,
	): Promise<string>;
}

/**
 * The restic steps of the VM jobs run in `offline` job units, which cannot see neo's database or its vault key (the unit
 * hides them from a job that reads images of unknown origin). So the jobs never open the vault: the server hands the
 * repository password over in a 0600 file of the job's folder (`restic.password`), the job reads it once and deletes it. It
 * is in no parameter, no argument list, no environment of the unit and no log.
 */
export const RESTIC_PASSWORD_FILE = "restic.password";

/** What a restic job can be given by a test: where restic keeps its cache. Nothing here is a secret. */
export interface VmResticJobDeps {
	cacheDir?: string;
}

/** Reads the password the server left in the job's folder, and removes the file at once. Waits a little for it. */
export async function takeResticPassword(
	dir: string,
	waitMs = 60_000,
): Promise<string> {
	if (dir === "")
		throw new NeoError("INTERNAL", "The job has no folder for its password");
	const path = join(dir, RESTIC_PASSWORD_FILE);
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			const text = await readFile(path, "utf8");
			await unlink(path).catch(() => {});
			const password = text.trim();
			if (password === "")
				throw new NeoError("INVALID", "The repository password is empty");
			return password;
		} catch (error) {
			if (error instanceof NeoError) throw error;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (Date.now() > deadline)
				throw new NeoError(
					"UNAVAILABLE",
					"The repository password never arrived",
				);
			await new Promise((r) => setTimeout(r, 100));
		}
	}
}

/**
 * Gives a started job the repository password (a 0600 file in its folder) and removes the file when the job is over, even
 * if the job never read it. A password that cannot be handed over cancels the job: it would only wait for it.
 */
export async function handOverPassword(
	jobs: Pick<JobService, "dirOf" | "watch" | "cancel">,
	port: Pick<VmResticPort, "password">,
	jobId: string,
): Promise<void> {
	const path = join(jobs.dirOf(jobId), RESTIC_PASSWORD_FILE);
	try {
		await writeFile(path, await port.password(), { mode: 0o600 });
		await chmod(path, 0o600);
	} catch (error) {
		await jobs.cancel(jobId).catch(() => {});
		await unlink(path).catch(() => {});
		throw error;
	}
	let unwatch: (() => void) | undefined;
	unwatch = jobs.watch(jobId, (view) => {
		if (!isFinal(view.state)) return;
		void unlink(path).catch(() => {});
		queueMicrotask(() => unwatch?.());
	});
}

/** The restic setup of a job: the password from its folder, the cache folder from `NEO_RESTIC_CACHE` (or the test's). */
export async function jobSetup(
	repo: ResticRepoParams,
	ctx: {
		id?: string;
		dir?: string;
		host: { docker: Pick<DockerDriver, "runOnce"> };
	},
	deps: VmResticJobDeps = {},
): Promise<ResticSetup> {
	const dir = ctx.dir ?? "";
	return {
		docker: ctx.host.docker,
		image: repo.image,
		repoDir: repo.repoDir,
		cacheDir:
			deps.cacheDir ??
			process.env.NEO_RESTIC_CACHE ??
			"/var/lib/neo/restic-cache",
		scratchDir: dir || "/tmp",
		password: await takeResticPassword(dir),
		...(ctx.id ? { jobId: ctx.id } : {}),
	};
}

/** `restic backup` of a staging folder (read-only at `/vm`): the snapshot's id. */
export async function backupFolder(
	setup: ResticSetup,
	dir: string,
	tags: string[],
	opts: { signal?: AbortSignal; onPercent?: (percent: number) => void } = {},
): Promise<{ snapshotId: string; bytesAdded: number | null }> {
	const out = await resticRun(
		setup,
		[
			"backup",
			"--host",
			"neo",
			"--tag",
			"neo",
			...tags.flatMap((t) => ["--tag", t]),
			VM_SOURCE,
		],
		{
			json: true,
			mounts: [
				{ source: dir, target: VM_SOURCE, readOnly: true, type: "bind" },
			],
			onLine: (line) => {
				const m = /"percent_done":\s*([0-9.]+)/.exec(line);
				if (m) opts.onPercent?.(Math.min(100, Number(m[1]) * 100));
			},
			...(opts.signal ? { signal: opts.signal } : {}),
		},
	);
	if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
	const summary = parseSummary(out.lines);
	if (!summary.snapshotId || !SNAPSHOT_ID.test(summary.snapshotId))
		throw new Error("restic did not report the snapshot it made");
	return { snapshotId: summary.snapshotId, bytesAdded: summary.bytesAdded };
}

/**
 * Gives a folder to neo's own user (the files restic restored as root are not the job's to read or remove otherwise).
 * Runs in the repository image: the Docker daemon, not neo, owns that folder's files for a moment.
 */
async function giveToNeo(
	setup: ResticSetup,
	dir: string,
	signal?: AbortSignal,
): Promise<void> {
	const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
	await setup.docker.runOnce({
		image: setup.image,
		entrypoint: "sh",
		// Restic restored as root, so a forged snapshot could carry a device node, a link or a setuid file: only plain files and
		// folders stay, the setuid and setgid bits go, and the owner is set without following links.
		args: [
			"-c",
			'find /out ! -type f ! -type d -delete; chmod -R u-s,g-s /out; chown -R -h -- "$1" /out',
			"sh",
			owner,
		],
		mounts: [
			{ source: dir, target: RESTORE_TARGET, readOnly: false, type: "bind" },
		],
		network: "none",
		labels: resticLabels(setup.jobId),
		onLine: () => {},
		...(signal ? { signal } : {}),
	});
}

/**
 * `restic restore` of one snapshot into a new folder of the job (0700, given to neo afterwards, also after a failure so the
 * job can remove what is there). Returns the folder that holds the backup's files. With `verify` restic reads every
 * restored file again and compares it with the repository.
 */
export async function restoreSnapshot(
	setup: ResticSetup,
	snapshotId: string,
	dir: string,
	opts: {
		verify?: boolean;
		signal?: AbortSignal;
		onPercent?: (percent: number) => void;
	} = {},
): Promise<string> {
	if (!SNAPSHOT_ID.test(snapshotId))
		throw new NeoError("INVALID", "That is not a snapshot id");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	let result: Awaited<ReturnType<typeof resticRun>> | null = null;
	try {
		result = await resticRun(
			setup,
			[
				"restore",
				snapshotId,
				"--target",
				RESTORE_TARGET,
				...(opts.verify ? ["--verify"] : []),
			],
			{
				json: true,
				readOnlyRepo: true,
				mounts: [
					{
						source: dir,
						target: RESTORE_TARGET,
						readOnly: false,
						type: "bind",
					},
				],
				onLine: (line) => {
					const m = /"percent_done":\s*([0-9.]+)/.exec(line);
					if (m) opts.onPercent?.(Math.min(100, Number(m[1]) * 100));
				},
				...(opts.signal ? { signal: opts.signal } : {}),
			},
		);
	} finally {
		await giveToNeo(setup, dir).catch(() => {});
	}
	if (result.code !== 0)
		throw new Error(resticFailure(result.lines, result.code));
	return join(dir, RESTORED_SUBDIR);
}

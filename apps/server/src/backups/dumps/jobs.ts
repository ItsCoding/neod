import { chmod, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	DumpEngine,
	NormalisedAbsolutePath,
	ServiceName,
	StackId,
	StackName,
} from "@neo/shared";
import { z } from "zod";
import { defineJob, type JobContext } from "../../jobs/service.js";
import { composeProjectOf, stackLayout } from "../../stacks/layout.js";
import { StackStore } from "../../stacks/store.js";
import {
	type BackupJobDeps,
	envBackupJobDeps,
	passwordOf,
} from "../docker/job-deps.js";
import {
	parseSnapshots,
	type ResticSetup,
	resticFailure,
	resticLabels,
	resticRun,
	stackTag,
} from "../docker/restic.js";
import { loadDump } from "./load.js";
import { dumpFileName, dumpPath, dumpTag } from "./scripts.js";
import { localDumpTransport } from "./transport.js";

// Restoring one database dump of a stack (B5), as a file into the restore area or loaded into the running database.

const STAMP = /^[0-9]{8}-[0-9]{4}$/;

export const DumpRestoreParams = z.object({
	stack: StackName,
	stackId: StackId,
	runId: z.string().min(1).max(64),
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
	service: ServiceName,
	engine: DumpEngine,
	mode: z.enum(["file", "load"]),
	/** `file`: the folder of the restore area the dump is copied into (made by this job). */
	destDir: NormalisedAbsolutePath.nullable(),
	stamp: z.string().regex(STAMP),
});
export type DumpRestoreParams = z.infer<typeof DumpRestoreParams>;

/** What a copy leaves behind for neo's user (the same rule as the folder copies): owned by neo so Files can open and remove it. */
const GIVE_TO_NEO_SCRIPT =
	'find /out \\( -type b -o -type c -o -type p -o -type s \\) -delete; chmod -R u-s,g-s /out; chown -R -h -- "$1" /out; chmod -R u+rwX /out';

const READY_WAIT_MS = 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Restores a dump. As a file: the dump of the snapshot is copied into a new folder of neo's restore area. Loaded: it is fetched into
 * a private folder, the other services of the stack are stopped, the dump is piped into the database of the service (started when
 * it is stopped), and the services that were stopped are started again, in every case. What the dump holds replaces what is in the
 * database; nothing is moved aside (a dump is not files), so the typed confirmation the server asked for is the safeguard.
 */
export function createDumpRestoreJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "dump.restore",
		params: DumpRestoreParams,
		steps: (p) =>
			p.mode === "file"
				? ["Check target", "Restore the dump"]
				: [
						"Check target",
						"Fetch the dump",
						"Stop the other services",
						"Load the dump",
						"Start the other services",
					],
		target: (p) => p.stack,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const stackDeps = deps.stack;
			const row = new StackStore(stackDeps.db).byId(p.stackId);
			if (!row || row.name !== p.stack)
				throw new Error("the stack does not exist any more");
			const setup: ResticSetup = {
				docker: ctx.host.docker,
				image: p.image,
				repoDir: p.repoDir,
				cacheDir: deps.cacheDir,
				scratchDir: ctx.dir ?? stackDeps.tmpDir ?? "/tmp",
				password: passwordOf(deps),
				jobId: ctx.id,
			};
			const wanted = dumpPath(p.service);

			ctx.step(0, "running");
			ctx.progress(null, "Check target");
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal: ctx.signal,
			});
			if (probe.code !== 0)
				throw new Error(resticFailure(probe.lines, probe.code));
			const listed = await resticRun(setup, ["snapshots", p.snapshotId], {
				readOnlyRepo: true,
				json: true,
				signal: ctx.signal,
			});
			const snap = parseSnapshots(listed.lines)[0];
			if (listed.code !== 0 || !snap)
				throw new Error("the backup to restore from is not in the repository");
			// the snapshot must be this stack's and hold this service's dump before anything is stopped or written
			if (!snap.tags.includes(stackTag(p.stack)))
				throw new Error("the backup does not belong to this stack");
			if (!snap.tags.includes(dumpTag(p.service)))
				throw new Error(`the backup holds no dump of ${p.service}`);
			ctx.step(0, "done");

			if (p.mode === "file") return restoreAsFile(ctx, p, setup, wanted);
			return loadIntoDatabase(ctx, p, setup, wanted, {
				project: composeProjectOf(row.name, stackLayout(stackDeps.roots, row)),
				scratch: setup.scratchDir,
			});
		},
	});
}

type RestoreCtx = JobContext<DumpRestoreParams>;

/** Copies the dump out of the snapshot into the restore area, as `<folder>/<service>.sql.gz` owned by neo. */
async function restoreAsFile(
	ctx: RestoreCtx,
	p: DumpRestoreParams,
	setup: ResticSetup,
	wanted: string,
) {
	if (!p.destDir) throw new Error("no folder was given for the dump");
	ctx.step(1, "running");
	ctx.progress(null, "Restore the dump");
	await mkdir(p.destDir, { recursive: true, mode: 0o700 });
	const mounts = [
		{
			source: p.destDir,
			target: "/out",
			readOnly: false,
			type: "bind" as const,
		},
	];
	const out = await resticRun(
		setup,
		["restore", p.snapshotId, "--target", "/out", "--include", wanted],
		{
			readOnlyRepo: true,
			signal: ctx.signal,
			mounts,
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
			mounts,
			network: "none",
			labels: resticLabels(ctx.id),
			onLine: () => {},
		})
		.catch(() => {});
	if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
	// the file sits at the top of the folder, not under dumps/
	const from = join(p.destDir, wanted);
	const to = join(p.destDir, dumpFileName(p.service));
	await rename(from, to).catch(() => {
		throw new Error("the dump was not in the restored backup");
	});
	await rm(join(p.destDir, "dumps"), { recursive: true, force: true });
	ctx.step(1, "done");
	return {
		stack: p.stack,
		runId: p.runId,
		snapshotId: p.snapshotId,
		service: p.service,
		mode: "file" as const,
		restoredTo: p.destDir,
		file: to,
	};
}

async function loadIntoDatabase(
	ctx: RestoreCtx,
	p: DumpRestoreParams,
	setup: ResticSetup,
	wanted: string,
	where: { project: ReturnType<typeof composeProjectOf>; scratch: string },
) {
	const docker = ctx.host.docker;
	const staging = await mkdtemp(join(where.scratch, "dump-load-"));
	let stopped: string[] = [];
	let startedTarget = false;
	let failure: unknown = null;
	let messages = 0;
	try {
		await chmod(staging, 0o700);
		ctx.step(1, "running");
		ctx.progress(null, "Fetch the dump");
		const mounts = [
			{
				source: staging,
				target: "/out",
				readOnly: false,
				type: "bind" as const,
			},
		];
		const fetched = await resticRun(
			setup,
			["restore", p.snapshotId, "--target", "/out", "--include", wanted],
			{
				readOnlyRepo: true,
				signal: ctx.signal,
				mounts,
				onLine: (line) => ctx.log(line),
			},
		);
		await docker
			.runOnce({
				image: p.image,
				entrypoint: "sh",
				args: [
					"-c",
					GIVE_TO_NEO_SCRIPT,
					"sh",
					`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
				],
				mounts,
				network: "none",
				labels: resticLabels(ctx.id),
				onLine: () => {},
			})
			.catch(() => {});
		if (fetched.code !== 0)
			throw new Error(resticFailure(fetched.lines, fetched.code));
		const file = join(staging, wanted);
		if (!(await stat(file).catch(() => null)))
			throw new Error("the dump was not in the restored backup");
		ctx.step(1, "done");

		// the service must have a container (a stopped one is started for the load)
		const find = async () =>
			(await docker.containers({ project: p.stack, all: true })).filter(
				(c) => c.service === p.service,
			);
		let mine = await find();
		if (mine.length === 0)
			throw new Error(
				`${p.service} has no container; deploy the stack, then load the dump`,
			);

		ctx.step(2, "running");
		ctx.progress(null, "Stop the other services");
		const running = (await docker.containers({ project: p.stack })).filter(
			(c) => c.state === "running" && c.service,
		);
		// recorded before the stop: a stop that fails half way is still undone below
		stopped = [
			...new Set(
				running
					.map((c) => c.service as string)
					.filter((service) => service !== p.service),
			),
		];
		if (stopped.length > 0) {
			ctx.log(`stopping ${stopped.join(", ")}`);
			await docker.compose.action(where.project, "stop", {
				services: stopped,
				onLine: (line) => ctx.log(line),
			});
		}
		if (!mine.some((c) => c.state === "running")) {
			ctx.log(`starting ${p.service} for the load`);
			startedTarget = true;
			await docker.compose.action(where.project, "start", {
				services: [p.service],
				onLine: (line) => ctx.log(line),
			});
			const until = Date.now() + READY_WAIT_MS;
			for (;;) {
				mine = await find();
				if (mine.some((c) => c.state === "running")) break;
				if (Date.now() > until) throw new Error(`${p.service} did not start`);
				await sleep(500);
			}
		}
		ctx.step(2, "done");

		ctx.step(3, "running");
		ctx.progress(null, "Load the dump");
		const target = mine.find((c) => c.state === "running");
		if (!target) throw new Error(`${p.service} is not running`);
		const done = await loadDump(
			localDumpTransport(docker),
			{ service: p.service, container: target.id, engine: p.engine },
			file,
			ctx.signal,
		);
		// a load that returns had no error: the client stops at the first one and the load fails with it
		messages = done.messages;
		ctx.step(3, "done");
	} catch (error) {
		failure = error;
	} finally {
		// the services that were stopped for the load run again, whatever happened; a service started for the load is stopped again
		const back = [...stopped];
		ctx.step(4, "running");
		try {
			if (back.length > 0)
				await docker.compose.action(where.project, "start", {
					services: back,
					onLine: (line) => ctx.log(line),
				});
			if (startedTarget)
				await docker.compose.action(where.project, "stop", {
					services: [p.service],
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
		await rm(staging, { recursive: true, force: true }).catch(() => {});
	}
	if (failure) throw failure;
	return {
		stack: p.stack,
		runId: p.runId,
		snapshotId: p.snapshotId,
		service: p.service,
		mode: "load" as const,
		messages,
		restoredTo: null,
		file: null,
	};
}

export const dumpRestoreJob = createDumpRestoreJob(() => envBackupJobDeps());

import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	createMockHelperHandle,
	type MockDocker,
	type MockHelper,
	type RunOnceSpec,
} from "@neo/host";
import type { StackName } from "@neo/shared";
import { eq } from "drizzle-orm";
import { dockerBackupRun, setting } from "../../db/schema.js";
import { VolumeService } from "../../docker/volumes.js";
import { createBackupMaintainJob } from "../../jobs/kinds/backup-maintain.js";
import { createVolumeBackupJob } from "../../jobs/kinds/volume-backup.js";
import { createVolumeRestoreJob } from "../../jobs/kinds/volume-restore.js";
import type { JobImpl } from "../../jobs/service.js";
import { DATA_LABEL } from "../../stacks/data/copier.js";
import type { StackData } from "../../stacks/data/service.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "../../stacks/test-support.js";
import { StorageService } from "../../storage/service.js";
import { createDumpRestoreJob } from "../dumps/jobs.js";
import { FakeDatabases } from "../dumps/mock-databases.js";
import { localDumpTransport } from "../dumps/transport.js";
import { KEEP_SINCE_KEY } from "../notes.js";
import type { BackupJobDeps } from "./job-deps.js";
import { FakeRestic, IMAGE } from "./mock-restic.js";
import { DockerBackupService } from "./service.js";

export {
	FakeRestic,
	type FakeSnapshot,
	IMAGE,
	type ResticCall,
} from "./mock-restic.js";

export interface DockerBackupRig {
	h: StackHarness;
	restic: FakeRestic;
	/** The databases behind `execStream` (B5): what a dump prints and what a load takes. */
	databases: FakeDatabases;
	storage: StorageService;
	helper: MockHelper;
	service: DockerBackupService;
	volumes: VolumeService;
	/** Where the apps' data lies, for a test that moves it (`stacks/data/rig.ts`, `attachData`). */
	apps: { data?: StackData };
	zone: { value: string };
	/** A folder bind mounts may come from in a test (`bindRoots`). */
	bindsDir: string;
	/** The folder of the share on this machine, where the repository lives. */
	shareDir: string;
	jobDeps: BackupJobDeps;
	/** Settings: share `nas`, folder `neo-backups/docker`, repository made. */
	setUp(): Promise<{ password: string }>;
	/** Creates a stack with `compose` and deploys it; waits until it is idle. */
	deploy(name: string, compose: string, acknowledge?: string[]): Promise<void>;
	/** Deploys the saved draft of a stack that exists. */
	redeploy(name: string, acknowledge?: string[]): Promise<void>;
	/** Waits for a job and the stack engine to be done with it. */
	done(jobId: string): Promise<void>;
	/** A snapshot as a run of the past left it: in the repository, with the row that says who started it. */
	history(
		snapshot: { time: number; tags: string[]; paths: string[] },
		trigger?: "scheduled" | "manual" | "pre-update",
	): { id: string; time: number; tags: string[] };
	/** From when the clean-up looks at who started a backup (the migration's stamp); 0: all of them. */
	since(ms: number): void;
	close(): Promise<void>;
}

export const APP_COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n";
export const DB_COMPOSE =
	"services:\n  db:\n    image: postgres:16\n    volumes:\n      - pg:/var/lib/postgresql/data\nvolumes:\n  pg: {}\n";

export async function dockerBackupRig(
	opts: {
		extraJobs?: JobImpl<unknown>[];
		image?: string | undefined;
		gate?: (row: unknown) => Promise<string | null>;
	} = {},
): Promise<DockerBackupRig> {
	// The share and the folders around it are handed to the backup rules, which never read `/tmp` (the temporary folder on
	// Linux), so the harness's folder is made beside the other test folders of the rigs, below node_modules.
	const tmpRoot = join(process.cwd(), "node_modules", ".neo-tmp");
	mkdirSync(tmpRoot, { recursive: true });
	const h = stackHarness({ key: randomBytes(32), tmpRoot });
	const restic = new FakeRestic(() => h.now.value);
	const own = h.host.docker.runOnce.bind(h.host.docker);
	h.host.docker.runOnce = (spec) =>
		spec.labels?.[DATA_LABEL] === "1" ? own(spec) : restic.runOnce(spec);
	h.host.docker.runOnceStream = restic.runOnceStream;
	const databases = new FakeDatabases(h.host.docker);
	h.host.docker.execStream = databases.execStream;
	(h.host.docker as unknown as MockDocker).addRegistryImage("postgres:16");
	const mnt = join(h.dirs.base, "mnt");
	mkdirSync(mnt, { recursive: true });
	const helper = createMockHelperHandle({
		now: () => h.now.value,
		mountRoot: mnt,
	});
	const storage = new StorageService({
		db: h.db,
		helper,
		clock: () => h.now.value,
		mountRoot: mnt,
		statusMaxAgeMs: 0,
	});
	await storage.add(
		{
			name: "nas",
			server: "nas.lan",
			export: "/volume1/neo",
			version: "3",
			readOnly: false,
		},
		["backups"],
	);
	// the folders a stack's bind mounts may come from in a test (the real roots, /srv and the like, are not the test's to use)
	const bindsDir = mkdtempSync(
		join(process.cwd(), "node_modules", ".neo-b8-rig-"),
	);
	const jobDeps: BackupJobDeps = {
		bindRoots: [bindsDir],
		stack: {
			db: h.db,
			secrets: h.secrets,
			roots: { projects: h.dirs.projects, state: h.dirs.state },
			proxySubnet: "172.30.0.0/16",
			lanSubnet: "172.29.0.0/16",
			lanIp: "192.168.1.50",
			clock: () => h.now.value,
			tmpDir: h.dirs.tmp,
		},
		cacheDir: join(h.dirs.base, "cache"),
		restoredRoot: join(h.dirs.base, "restored"),
		// the host's own disk is not a test's to judge: room is plentiful unless a test says otherwise
		statfs: () => ({ capacityBytes: 2 ** 40, availableBytes: 2 ** 40 }),
	};
	h.jobs.register(createVolumeBackupJob(() => jobDeps) as JobImpl<unknown>);
	h.jobs.register(createVolumeRestoreJob(() => jobDeps) as JobImpl<unknown>);
	h.jobs.register(createBackupMaintainJob(() => jobDeps) as JobImpl<unknown>);
	h.jobs.register(createDumpRestoreJob(() => jobDeps) as JobImpl<unknown>);
	for (const job of opts.extraJobs ?? []) h.jobs.register(job);
	mkdirSync(h.dirs.tmp, { recursive: true });
	const apps: DockerBackupRig["apps"] = {};
	const volumes = new VolumeService({
		docker: h.host.docker,
		clock: () => h.now.value,
		dataOf: (name) => apps.data?.volumeOf(name) ?? null,
	});
	const zone = { value: "UTC" };
	const service = new DockerBackupService({
		db: h.db,
		secrets: h.secrets,
		clock: () => h.now.value,
		zone: () => zone.value,
		jobs: h.jobs,
		storage,
		stacks: {
			list: () => h.service.store.list(),
			byName: (name) => h.service.store.byName(name),
			byId: (id) => h.service.store.byId(id),
			layoutOf: (row) => h.service.layoutOf(row),
			services: async (name, o) =>
				(await h.service.knownServices(name, o)).map((s) => ({
					name: s.name,
					image: s.image,
					mounts: s.mounts,
				})),
			busy: (name) => h.service.busyByName().has(name),
		},
		volumes: () => volumes.list(),
		data: {
			targetOf: (row, name) => apps.data?.targetOf(row, name) ?? null,
			movedFolders: (row) => apps.data?.movedFolders(row) ?? [],
			leftFolders: (row) => apps.data?.leftFolders(row) ?? [],
			readyFor: async (row, name) => apps.data?.readyFor(row, name),
		},
		docker: h.host.docker,
		dumps: {
			containers: (filter) => h.host.docker.containers(filter),
			transport: localDumpTransport(h.host.docker),
		},
		image: () => ("image" in opts ? opts.image : IMAGE),
		gate: opts.gate as never,
		cacheDir: jobDeps.cacheDir,
		bindRoots: [bindsDir],
		// the same seam as the jobs' (a test narrows `jobDeps.statfs`)
		statfs: (path) =>
			jobDeps.statfs?.(path) ?? {
				capacityBytes: 2 ** 40,
				availableBytes: 2 ** 40,
			},
		projectsRoot: h.dirs.projects,
		scratchDir: h.dirs.tmp,
	});

	// the rule in its own form: a test of what an older backup keeps sets the stamp itself (`since`)
	h.db
		.update(setting)
		.set({ value: 0 })
		.where(eq(setting.key, KEEP_SINCE_KEY))
		.run();

	const redeploy = async (name: string, acknowledge: string[] = []) => {
		const result = await h.service.deploy({
			name: name as StackName,
			opId: opId(),
			acknowledge,
			// a tick counts for what was shown with it
			shown: await shownBy(h.service, name),
		} as never);
		await h.jobs.ended(result.jobId);
		await waitFor(
			() => !h.service.busyByName().has(name),
			"the stack to be idle",
		);
	};
	const done = async (jobId: string) => {
		await h.jobs.ended(jobId);
		service.settle();
	};
	return {
		h,
		restic,
		databases,
		storage,
		helper,
		service,
		volumes,
		apps,
		zone,
		history(snapshot, trigger = "scheduled") {
			const snap = restic.seed(snapshot);
			const name = snapshot.tags
				.find((t) => t.startsWith("stack:"))
				?.slice("stack:".length);
			h.db
				.insert(dockerBackupRun)
				.values({
					id: randomUUID(),
					jobId: "none",
					stackId: (name && h.service.store.byName(name)?.id) || "elsewhere",
					kind: "backup",
					at: snapshot.time,
					result: "succeeded",
					snapshotId: snap.id,
					trigger,
				})
				.run();
			return snap;
		},
		since(ms) {
			h.db
				.update(setting)
				.set({ value: ms })
				.where(eq(setting.key, KEEP_SINCE_KEY))
				.run();
		},
		shareDir: join(mnt, "nas"),
		bindsDir,
		jobDeps,
		async setUp() {
			await service.update({
				target: { mount: "nas", folder: "neo-backups/docker" },
			});
			return service.initRepository();
		},
		async deploy(name, compose, acknowledge = []) {
			await h.service.create(inlineInput(name, { compose }));
			await redeploy(name, acknowledge);
		},
		redeploy,
		done,
		async close() {
			storage.stop();
			rmSync(bindsDir, { recursive: true, force: true });
			await h.close();
		},
	};
}

import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	createMockHelperHandle,
	createMockVm,
	type HelperClient,
	type MockHelper,
} from "@neo/host";
import type { BoxId, JobKind, JobView } from "@neo/shared";
import { eq } from "drizzle-orm";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import type { RunTool } from "../jobs/kinds/machine-create.js";
import type { AwayWait } from "../jobs/kinds/on-box.js";
import { createVmBackupJob } from "../jobs/kinds/vm-backup.js";
import { vmBackupFolderJob } from "../jobs/kinds/vm-backup-folder.js";
import { vmBackupPruneJob } from "../jobs/kinds/vm-backup-prune.js";
import { createVmBackupVerifyJob } from "../jobs/kinds/vm-backup-verify.js";
import { createVmRestoreJob } from "../jobs/kinds/vm-restore.js";
import { offlineInaccessiblePaths } from "../jobs/offline-paths.js";
import { type JobImpl, JobService } from "../jobs/service.js";
import { type DiskGuard, permissiveGuard } from "../machines/guard.js";
import { type RigDisks, rigPlaces } from "../machines/places-rig.js";
import { MachineService } from "../machines/service.js";
import { StorageService } from "../storage/service.js";
import { FakeRestic, IMAGE } from "./docker/mock-restic.js";
import {
	type ResticSetup,
	resticRun,
	resticSnapshots,
} from "./docker/restic.js";
import { BackupService } from "./engine.js";
import { KEEP_SINCE_KEY } from "./notes.js";
import type { VmResticJobDeps, VmResticPort } from "./vm-restic.js";

const RIG_PASSWORD = "r".repeat(43);

export const T0 = Date.UTC(2026, 10, 5, 3, 30, 0);

export interface Rig {
	base: string;
	db: Db;
	vm: ReturnType<typeof createMockVm>;
	helper: MockHelper;
	machines: MachineService;
	storage: StorageService;
	jobs: JobService;
	backups: BackupService;
	/** The fake restic, when the rig was made with `restic: true`. */
	restic: FakeRestic | undefined;
	/** Where the repository lives on the fake share. */
	repoDir: string;
	/** The folder a backup is staged in. */
	stagingDir: string;
	now: { value: number };
	/** What the engine logged as information (`onInfo`). */
	info: { message: string; detail: Record<string, unknown> }[];
	/** What the engine reported as errors (`onError`), and the audit entries it wrote (`audit`). */
	errors: { what: string; error: unknown }[];
	audit: {
		action: string;
		target?: string;
		detail?: Record<string, unknown>;
	}[];
	/** Holds every backup job at its start until released (to look at the machine while it is held). */
	gate: { wait: Promise<void> | null };
	/**
	 * The state of the repository the port reports (`restic: true`): ready, never set up, or set up but not reachable now.
	 * And whether the state lock is configured, and how much room the staging folder has.
	 */
	world: {
		repo: "ready" | "unset" | "down";
		locked: boolean;
		stagingFree: number;
		/** Where the repository is now (the Docker backups' target moved); default: the rig's own folder. */
		repoDir?: string;
	};
	dispose(): void;
}

/** A backup rig on the mock host: a real storage service over a temporary mount root, real jobs run in this process. */
export async function makeRig(
	opts: {
		dataKey?: Buffer;
		vm?: ReturnType<typeof createMockVm>;
		extraJobs?: JobImpl<unknown>[];
		poolDirOf?: (pool: string) => string;
		/** How much room the backup job finds in its staging folder after a failed move (default: the real file system). */
		jobFreeBytes?: (dir: string) => Promise<number>;
		/** The stream route's look at the room in the VM pool (default: every 15 s, of the real folder). */
		watch?: { everyMs?: number; freeBytes?: () => Promise<number> };
		/** `qemu-img` for the restore job's image check, used when the host cannot describe an image itself. */
		restoreTool?: RunTool;
		/** Backups go to a restic repository (a fake one, in memory): the port the engine is given, and the fake itself. */
		restic?: boolean;
		/**
		 * The jobs run as they do on a real host: the paths an `offline` job unit cannot see (the database, the key, the uploads) are
		 * mode-000 nodes, `NEO_DB` and `NEO_SECRET_KEY` point at them, and no deps are injected into the restic jobs.
		 */
		sandbox?: boolean;
		/** The machines' disk guard (default: one that lets everything through). */
		guard?: DiskGuard;
		/** Two data disks next to the system disk (default: a server without any). */
		disks?: RigDisks;
		/** How long a backup job waits for a box that is away when it removes its scratch copy there (default: the real wait). */
		awayWait?: AwayWait;
		/** How long a backup waits for another copy on a second box, and how long it reads on without a renewed lease. */
		busyWait?: { maxMs: number; pollMs: number };
		lostMs?: number;
		/** What the engine calls a box (`boxName`). */
		boxName?: (id: BoxId) => string | undefined;
		/** The neo-helper the jobs get as `host.helper` (the UEFI and TPM state of box 1); the storage keeps using the mock one. */
		hostHelper?: HelperClient;
	} = {},
): Promise<Rig> {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-backups-")));
	mkdirSync(join(base, "mnt"), { recursive: true });
	const db = openDb(":memory:");
	runMigrations(db);
	// the clean-up's rule in its own form: a test of what an older backup keeps sets the stamp itself
	db.update(setting)
		.set({ value: 0 })
		.where(eq(setting.key, KEEP_SINCE_KEY))
		.run();
	const now = { value: T0 };
	const info: Rig["info"] = [];
	const errors: Rig["errors"] = [];
	const audit: Rig["audit"] = [];
	const vm = opts.vm ?? createMockVm({ clock: () => now.value });
	const helper = createMockHelperHandle({
		now: () => now.value,
		mountRoot: join(base, "mnt"),
	});
	const host = {
		...createHost({ NEO_HOST: "mock" }),
		vm,
		helper: opts.hostHelper ?? helper,
	};
	const stagingDir = join(base, "staging");
	const repoDir = join(base, "mnt", "nas", "neo-backups", "repo");
	let restic: FakeRestic | undefined;
	let port: VmResticPort | undefined;
	let resticDeps: (() => VmResticJobDeps) | undefined;
	const world: Rig["world"] = {
		repo: "ready",
		locked: false,
		stagingFree: 2 ** 50,
	};
	// The real host's view of an offline job: the database and the key are mode-000 nodes (see `sandbox`).
	const savedEnv = { ...process.env };
	if (opts.sandbox) {
		const dir = join(base, "sandbox");
		mkdirSync(dir);
		const env = {
			NEO_DB: join(dir, "neo.db"),
			NEO_SECRET_KEY: join(dir, "secret.key"),
			NEO_UPLOADS_DIR: join(dir, "uploads"),
		};
		for (const path of offlineInaccessiblePaths(env))
			if (path.startsWith(dir)) {
				mkdirSync(path);
				chmodSync(path, 0o000);
			}
		process.env.NEO_DB = env.NEO_DB;
		process.env.NEO_SECRET_KEY = env.NEO_SECRET_KEY;
		process.env.NEO_RESTIC_CACHE = join(base, "cache");
	}
	if (opts.restic) {
		restic = new FakeRestic(() => now.value);
		restic.repo = { password: RIG_PASSWORD, snapshots: [] };
		host.docker.runOnce = restic.runOnce;
		host.docker.runOnceStream = restic.runOnceStream;
		mkdirSync(repoDir, { recursive: true });
		const setup = (): ResticSetup => ({
			docker: host.docker,
			image: IMAGE,
			repoDir,
			cacheDir: join(base, "cache"),
			scratchDir: base,
			password: RIG_PASSWORD,
		});
		// What DockerBackupService does for the engine, in a few lines (its own tests cover the real thing).
		port = {
			repo: async () =>
				world.repo === "ready"
					? {
							ok: true,
							mount: "nas",
							repoDir: world.repoDir ?? repoDir,
							image: IMAGE,
						}
					: world.repo === "down"
						? {
								ok: false,
								configured: true,
								reason: "The NAS share nas is not reachable",
							}
						: {
								ok: false,
								configured: false,
								reason: "Set up the backup repository first",
							},
			password: async () => RIG_PASSWORD,
			forget: async (ids, repo) => {
				const out = await resticRun({ ...setup(), repoDir: repo.repoDir }, [
					"forget",
					...ids,
				]);
				if (out.code !== 0) throw new Error("forget failed");
			},
			snapshots: async (uuid, repo) =>
				resticSnapshots({ ...setup(), repoDir: repo.repoDir }, [
					"--tag",
					`vm:${uuid}`,
				]),
			dump: async (id, path) =>
				(await resticRun(setup(), ["dump", id, path])).lines.join("\n"),
		};
		// The password arrives the way it does on a host (a file in the job's folder); only the cache folder is the test's own.
		if (!opts.sandbox) resticDeps = () => ({ cacheDir: join(base, "cache") });
	}
	const machines = new MachineService({
		driver: vm,
		db,
		clock: () => now.value,
		guard: opts.guard ?? permissiveGuard,
		...(opts.disks ? { places: rigPlaces(vm, opts.disks) } : {}),
		pollMs: 3_600_000,
	});
	await machines.start();
	const jobs = new JobService({
		db,
		root: join(base, "jobs"),
		clock: () => now.value,
		mode: "in-process",
		host,
	});
	const gate: Rig["gate"] = { wait: null };
	const backup = createVmBackupJob({
		...(opts.poolDirOf ? { poolDirOf: opts.poolDirOf as never } : {}),
		...(opts.jobFreeBytes ? { freeBytes: opts.jobFreeBytes } : {}),
		...(opts.watch ? { watch: opts.watch } : {}),
		...(resticDeps ? { resticDeps } : {}),
		...(opts.awayWait ? { awayWait: opts.awayWait } : {}),
		...(opts.busyWait ? { busyWait: opts.busyWait } : {}),
		...(opts.lostMs ? { lostMs: opts.lostMs } : {}),
	});
	jobs.register({
		...backup,
		run: async (ctx: never) => {
			if (gate.wait) await gate.wait;
			return backup.run(ctx);
		},
	} as JobImpl<unknown>);
	jobs.register(
		createVmBackupVerifyJob({
			...(resticDeps ? { resticDeps } : {}),
			stagingRoot: stagingDir,
		}) as JobImpl<unknown>,
	);
	jobs.register(vmBackupFolderJob as JobImpl<unknown>);
	jobs.register(vmBackupPruneJob as JobImpl<unknown>);
	jobs.register(
		createVmRestoreJob({
			...(opts.restoreTool ? { runTool: opts.restoreTool } : {}),
			...(resticDeps ? { resticDeps } : {}),
			stagingRoot: stagingDir,
			...(opts.poolDirOf ? { poolDirOf: opts.poolDirOf } : {}),
			...(opts.awayWait ? { awayWait: opts.awayWait } : {}),
		}) as JobImpl<unknown>,
	);
	for (const job of opts.extraJobs ?? []) jobs.register(job);
	const storage = new StorageService({
		db,
		helper,
		clock: () => now.value,
		mountRoot: join(base, "mnt"),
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
	const backups = new BackupService({
		db,
		clock: () => now.value,
		storage,
		machines,
		jobs,
		dataKey: opts.dataKey,
		neoVersion: "0.0.0-test",
		zone: () => "UTC",
		// the machines of the tests have 100 GB disks; how much room the host running the tests has is not under test
		freeBytes: async (path) =>
			path.startsWith(stagingDir) ? world.stagingFree : 2 ** 50,
		stateLocked: () => world.locked,
		...(opts.boxName ? { boxName: opts.boxName } : {}),
		helper,
		...(port ? { restic: port, stagingDir } : {}),
		onInfo: (message, detail) => info.push({ message, detail }),
		onError: (what, error) => errors.push({ what, error }),
		audit: (entry) => audit.push(entry),
	});
	return {
		base,
		db,
		vm,
		helper,
		machines,
		storage,
		jobs,
		backups,
		restic,
		repoDir,
		stagingDir,
		now,
		info,
		errors,
		audit,
		gate,
		world,
		dispose() {
			backups.stop();
			storage.stop();
			machines.stop();
			for (const key of ["NEO_DB", "NEO_SECRET_KEY", "NEO_RESTIC_CACHE"])
				if (savedEnv[key] === undefined) delete process.env[key];
				else process.env[key] = savedEnv[key];
			if (opts.sandbox)
				for (const name of readdirSync(join(base, "sandbox")))
					chmodSync(join(base, "sandbox", name), 0o700);
			// a retention that is still looking into the repository may be making its scratch folder as this goes
			rmSync(base, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 50,
			});
		},
	};
}

/**
 * Waits until a job is final and returns its view. A mock job ends within seconds; the deadline stays below the unit tests'
 * own 30 s, so that a job that hangs is named. A test on a real host passes more.
 */
export async function finished(
	jobs: JobService,
	id: string,
	timeoutMs = 25_000,
): Promise<JobView> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		const view = jobs.get(id);
		if (
			view &&
			["succeeded", "failed", "cancelled", "interrupted"].includes(view.state)
		) {
			await jobs.ended(id);
			return jobs.get(id) as JobView;
		}
		await new Promise((r) => setTimeout(r, 10));
	}
	const last = jobs.get(id);
	const step = last?.steps?.find((s) => s.state === "running")?.label;
	throw new Error(
		`job ${id} did not finish within ${timeoutMs / 1000} s: ${
			last
				? `${last.state}, step ${step ?? "none"}, message ${JSON.stringify(last.message)}`
				: "there is no such job"
		}`,
	);
}

export type { JobKind };

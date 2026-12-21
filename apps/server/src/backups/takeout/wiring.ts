import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	EMPTY_STORAGE_LAYOUT,
	type ICloudTarget,
	MOUNT_ROOT,
	type StorageLayout,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobImpl, JobService } from "../../jobs/service.js";
import type { SecretStore } from "../../secrets/store.js";
import { createMoveDeps } from "../../storage/move-deps.js";
import type { MoveDeps } from "../../storage/move-folder.js";
import type { StorageService } from "../../storage/service.js";
import { ICloudAccount } from "../icloud/account.js";
import {
	type HomeAccess,
	DEFAULT_ROOTS as ICLOUD_ROOTS,
	icloudFolders,
	type PathDeps,
} from "../icloud/paths.js";
import { groupId } from "../icloud/run-folders.js";
import { MOVE_ROOT, today } from "../icloud/wiring.js";
import { hostZone } from "../time.js";
import { createTakeoutDuplicatesJob } from "./duplicate-jobs.js";
import {
	createTakeoutAuditJob,
	createTakeoutFolderJob,
	createTakeoutImportJob,
	createTakeoutSurveyJob,
	DEFAULT_STATE_DIR,
	type IcloudArchive,
	type ImmichConnection,
	icloudArchiveOf,
	immichOf,
	TAKEOUT_IMMICH_KEY,
	type TakeoutJobDeps,
	userOfProcess,
} from "./jobs.js";
import { mockReport } from "./mock-report.js";
import { mockTakeoutRunOnce } from "./mock-worker.js";
import { TakeoutMover } from "./move.js";
import { DEFAULT_ROOTS } from "./paths.js";
import {
	createTakeoutApplyJob,
	createTakeoutCloseJob,
	createTakeoutPlanJob,
	createTakeoutUndoJob,
} from "./repair-jobs.js";
import { TakeoutService } from "./service.js";
import { TakeoutStore } from "./store.js";
import { planWho, type WhoDeps } from "./who.js";

export interface TakeoutWiring {
	db: Db;
	secrets: SecretStore;
	clock: () => number;
	jobs: JobService;
	docker: DockerDriver;
	/** The login user's home folder, through the file service; none: a folder in it cannot be chosen. */
	home?: Pick<HomeAccess, "targets" | "files">;
	/** The storage layout (which share is the Home share). Absent: none is set. */
	layout?: () => StorageLayout;
	/** The host's time zone (the old folder's name holds the date). */
	zone?: () => string;
	/** Tests: what is looked at before a move, and where its journals are kept. */
	moveDeps?: (real: MoveDeps) => MoveDeps;
	moveRoot?: string;
	/** The id of the group `neo-stacks` (null: there is none); the mock host uses its own group. */
	stacksGid?: () => Promise<number | null>;
	storage?: StorageService | undefined;
	repositoryDir: () => Promise<string | null>;
	/** Tests: the iCloud archive and its copying, instead of the iCloud item's. */
	icloud?: {
		archive: () => IcloudArchive | null;
		copy: () => {
			running: boolean;
			lastRunAt: number | null;
			unfinished?: boolean;
		};
		/** The Immich the iCloud item is connected to and its key. */
		immich?: () => ImmichConnection | null;
		/** Every folder of the iCloud archive, instead of those of the account (the folders of a test are not `/mnt/neo`). */
		folders?: () => string[];
		/** The same for the folders in the home folder (names below it). */
		homeFolders?: () => string[];
	};
	/** The mock host: a worker that only plays, and its own folders for the copy and the index on this host. */
	mock?: {
		localRoot: string | undefined;
		/** Where the mock shares are, and what mountinfo says of them. */
		sharesRoot?: string | undefined;
		mountinfo?: () => Promise<string>;
		/** Where the mock file service's root really is (a folder in the home folder is a folder below it). */
		homeRoot?: string | undefined;
		stateDir: string | undefined;
		/** Tests: the disk of the folder, and the folders of neo on it. */
		statfs?: NonNullable<PathDeps["statfs"]>;
		systemPaths?: string[];
		/** What neo's own disk keeps free for the index (a test's disk is no judge: none by default). */
		stateReserveBytes?: number;
	};
}

export interface WiredTakeout {
	service: TakeoutService;
	store: TakeoutStore;
	/** When the iCloud archive's last copy ended (the attention list compares it with the last audit). */
	icloudLastRunAt: () => number | null;
}

/** The folders of the iCloud account that are in the login user's home folder (names below it). */
function icloudHomeFolders(
	settings: {
		drive?: ICloudTarget | null;
		photos?: ICloudTarget | null;
	} | null,
): string[] {
	return [settings?.drive, settings?.photos]
		.filter((t): t is ICloudTarget => t?.place === "home")
		.map((t) => t.folder);
}

/** The newest iCloud photo run that is over did not succeed: the archive's library file may be that of an older run. */
function icloudUnfinished(jobs: JobService): boolean {
	const last = jobs.newestFinal("icloud.sync");
	return last !== null && last.state !== "succeeded";
}

/** The jobs and the service of the panel. */
export function wireTakeout(w: TakeoutWiring): WiredTakeout {
	const homeRoot = w.mock?.homeRoot;
	const home: HomeAccess | undefined = w.home
		? {
				...w.home,
				...(homeRoot
					? { hostPath: (path: string) => join(homeRoot, path) }
					: {}),
			}
		: undefined;
	let paths: TakeoutJobDeps["paths"] = {
		roots: DEFAULT_ROOTS,
		...(home ? { home } : {}),
	};
	let stateDir = process.env.NEO_TAKEOUT_STATE ?? DEFAULT_STATE_DIR;
	if (w.mock) {
		w.docker.runOnce = mockTakeoutRunOnce(w.docker.runOnce);
		const local = w.mock.localRoot;
		if (local && existsSync(local))
			paths = {
				roots: {
					local: realpathSync(local),
					shares: w.mock.sharesRoot ?? MOUNT_ROOT,
				},
				...(home ? { home } : {}),
				mountinfo: w.mock.mountinfo ?? (async () => ""),
				// a disk of the test's or the developer's machine is no judge of neo's own folders
				systemPaths: w.mock.systemPaths ?? [],
				...(w.mock.statfs ? { statfs: w.mock.statfs } : {}),
			};
		if (w.mock.stateDir) stateDir = w.mock.stateDir;
		else if (local) stateDir = join(local, ".state");
	}
	const store = new TakeoutStore(w.db, w.clock);
	const account = new ICloudAccount(w.db, w.secrets, w.clock);
	const layout = w.layout ?? (() => EMPTY_STORAGE_LAYOUT);
	const whoDeps: WhoDeps = {
		paths,
		layout,
		neoUser: userOfProcess(),
		// the mock host has no such group: its jobs run in the server's own process
		stacksGid:
			w.stacksGid ??
			(w.mock
				? async () => process.getgid?.() ?? null
				: () => groupId("neo-stacks")),
	};
	const icloudFolderList =
		w.icloud?.folders ??
		(() => icloudFolders(ICLOUD_ROOTS, account.settings()));
	const homeFolderList =
		w.icloud?.homeFolders ?? (() => icloudHomeFolders(account.settings()));
	const lastRunAt = () =>
		(w.icloud ? w.icloud.copy().lastRunAt : account.state().lastRun?.at) ??
		null;
	const deps: TakeoutJobDeps = {
		store,
		paths,
		clock: w.clock,
		user: userOfProcess(),
		stateDir,
		icloudFolders: icloudFolderList,
		icloudArchive: w.icloud?.archive ?? (() => icloudArchiveOf(account)),
		// the iCloud item's Immich when it has one, else the one made in the Repair tab (D14)
		immich: () => {
			const icloud = w.icloud?.immich?.() ?? null;
			return icloud ?? immichOf(account, store, w.secrets);
		},
		// jobs of this process know whether a copy is going now; a job unit only knows when the last one ended
		icloudCopy:
			w.icloud?.copy ??
			(() => ({
				running:
					w.jobs.activeParams("icloud.sync").length > 0 ||
					w.jobs.activeParams("icloud.test").length > 0,
				lastRunAt: account.state().lastRun?.at ?? null,
				unfinished: icloudUnfinished(w.jobs),
			})),
		...(w.mock
			? { mock: true, stateReserveBytes: w.mock.stateReserveBytes ?? 0 }
			: {}),
	};
	// jobs that run in this process (the mock host) use what the server has; a job unit builds the same from its environment
	for (const impl of [
		createTakeoutSurveyJob(() => deps),
		createTakeoutImportJob(() => deps),
		createTakeoutAuditJob(() => deps),
		createTakeoutFolderJob(() => deps),
		createTakeoutPlanJob(() => deps),
		createTakeoutApplyJob(() => deps),
		createTakeoutUndoJob(() => deps),
		createTakeoutCloseJob(() => deps),
		createTakeoutDuplicatesJob(() => deps),
	])
		w.jobs.register(impl as JobImpl<unknown>);
	const service = new TakeoutService({
		store,
		jobs: w.jobs,
		paths,
		storage: w.storage,
		docker: w.docker,
		repositoryDir: w.repositoryDir,
		icloudFolders: icloudFolderList,
		icloudHomeFolders: homeFolderList,
		layout,
		workerUser: (archive) => planWho(whoDeps, archive),
		icloudLastRunAt: lastRunAt,
		icloudArchive: deps.icloudArchive as NonNullable<
			TakeoutJobDeps["icloudArchive"]
		>,
		icloudCopy: deps.icloudCopy as NonNullable<TakeoutJobDeps["icloudCopy"]>,
		immich: () => {
			const found = deps.immich?.() ?? null;
			return found
				? {
						container: found.chosen.container,
						project: found.chosen.project,
						source: found.source ?? "icloud",
					}
				: null;
		},
		immichKey: {
			put: (key) => w.secrets.put(TAKEOUT_IMMICH_KEY, key),
			delete: () => w.secrets.delete(TAKEOUT_IMMICH_KEY),
		},
		clock: w.clock,
		stateDir,
		...(w.mock
			? {
					openIndex: () => {
						const audit = store.state().audit;
						return audit ? mockReport(audit.icloud === "ok", audit.at) : null;
					},
				}
			: {}),
	});
	const journalRoot = w.moveRoot ?? MOVE_ROOT;
	service.move = new TakeoutMover({
		db: w.db,
		clock: w.clock,
		store,
		jobs: w.jobs,
		paths,
		who: whoDeps,
		docker: w.docker,
		account,
		moveDeps: (w.moveDeps ?? ((real: MoveDeps) => real))(
			createMoveDeps({ home: paths.home?.files, journalRoot }),
		),
		journalRoot,
		today: () => today((w.zone ?? hostZone)(), w.clock()),
		prepare: (loc) => service.createFolder(loc),
		repositoryDir: w.repositoryDir,
		icloudFolders: icloudFolderList,
		icloudHomeFolders: homeFolderList,
		layout,
	});
	return { store, icloudLastRunAt: lastRunAt, service };
}

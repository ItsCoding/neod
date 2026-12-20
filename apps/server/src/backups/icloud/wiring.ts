import { existsSync, realpathSync } from "node:fs";
import type { DockerDriver } from "@neo/host";
import { MOUNT_ROOT } from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobImpl, JobService } from "../../jobs/service.js";
import type { SecretStore } from "../../secrets/store.js";
import type { StorageService } from "../../storage/service.js";
import type { ItemsService } from "../items/service.js";
import { ICloudAccount } from "./account.js";
import type { Announcer } from "./announce.js";
import { createICloudDriver } from "./driver.js";
import {
	createICloudFolderJob,
	createICloudSyncJob,
	createICloudTestJob,
	type ICloudJobDeps,
	userOfProcess,
} from "./jobs.js";
import { mockICloudRunOnce } from "./mock-worker.js";
import { DEFAULT_ROOTS, type PathDeps } from "./paths.js";
import { ICloudService } from "./service.js";

export interface ICloudWiring {
	db: Db;
	secrets: SecretStore;
	clock: () => number;
	zone: () => string;
	jobs: JobService;
	items: ItemsService;
	docker: DockerDriver;
	storage?: StorageService | undefined;
	repositoryDir: () => Promise<string | null>;
	/** The mock host: a worker that only plays, and its own folder for archives on this host. */
	mock?: {
		localRoot: string | undefined;
		/** Tests: the disk of the archive folder, and the folders of neo on it. */
		statfs?: NonNullable<PathDeps["statfs"]>;
		systemPaths?: string[];
	};
	/** Waits of a scheduled run that found Apple or the network down (tests shorten them). */
	retryMs?: readonly number[];
	/** The heads-up before a scheduled run (the notification service, or a stand-in in tests). None: it starts at once. */
	announce?: Announcer;
}

/** The item kind, its jobs and the service of the panel. */
export function wireICloud(w: ICloudWiring): ICloudService {
	let paths: PathDeps = { roots: DEFAULT_ROOTS };
	if (w.mock) {
		w.docker.runOnce = mockICloudRunOnce(w.docker.runOnce);
		const local = w.mock.localRoot;
		if (local && existsSync(local))
			paths = {
				roots: { local: realpathSync(local), shares: MOUNT_ROOT },
				mountinfo: async () => "",
				// a disk of the test's or the developer's machine is no judge of neo's own folders
				systemPaths: w.mock.systemPaths ?? [],
				...(w.mock.statfs ? { statfs: w.mock.statfs } : {}),
			};
	}
	const account = new ICloudAccount(w.db, w.secrets, w.clock);
	const deps: ICloudJobDeps = {
		account,
		paths,
		clock: w.clock,
		zone: w.zone,
		user: userOfProcess(),
		retryMs: w.retryMs ?? [5, 20, 60].map((minutes) => minutes * 60_000),
		codeWaitSeconds: 300,
		...(w.announce ? { announce: w.announce } : {}),
	};
	// jobs that run in this process (the mock host) use what the server has; a job unit builds the same from its environment
	for (const impl of [
		createICloudSyncJob(() => deps),
		createICloudTestJob(() => deps),
		createICloudFolderJob(() => deps),
	])
		w.jobs.register(impl as JobImpl<unknown>);
	w.items.registerKind(
		createICloudDriver({
			account,
			ledger: w.items.ledger,
			jobs: w.jobs,
			roots: paths.roots,
			clock: w.clock,
		}),
	);
	return new ICloudService({
		account,
		jobs: w.jobs,
		paths,
		storage: w.storage,
		docker: w.docker,
		repositoryDir: w.repositoryDir,
		announce: w.announce,
	});
}

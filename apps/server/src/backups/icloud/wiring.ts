import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	EMPTY_STORAGE_LAYOUT,
	MOUNT_ROOT,
	type StorageLayout,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobImpl, JobService } from "../../jobs/service.js";
import type { SecretStore } from "../../secrets/store.js";
import { createMoveDeps } from "../../storage/move-deps.js";
import { fsReader, type MoveDeps } from "../../storage/move-folder.js";
import type { StorageService } from "../../storage/service.js";
import type { ItemsService } from "../items/service.js";
import { pathOf, DEFAULT_ROOTS as TAKEOUT_ROOTS } from "../takeout/paths.js";
import { TakeoutStore } from "../takeout/store.js";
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
import { ICloudMover, type StackOps } from "./move.js";
import { DEFAULT_ROOTS, type HomeAccess, type PathDeps } from "./paths.js";
import { groupId, type RunFolderDeps } from "./run-folders.js";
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
	/** The login user's home folder, through the file service; none: a folder in it cannot be chosen. */
	home?: Pick<HomeAccess, "targets" | "files">;
	/** The storage layout (which share is the Home share). Absent: none is set. */
	layout?: () => StorageLayout;
	/** The id of the group `neo-stacks`; by default read from `/etc/group`. */
	stacksGid?: () => Promise<number | null>;
	/** The mock host: a worker that only plays, and its own folder for archives on this host. */
	mock?: {
		localRoot: string | undefined;
		/** Where the import's own folders on this host are (`/srv/takeout` on a real host). */
		takeoutLocalRoot?: string | undefined;
		/** Where the mock file service's root really is (a folder in the home folder is a folder below it). */
		homeRoot?: string | undefined;
		/** Tests: where the shares are mounted, and what `/proc/self/mountinfo` says (a share is only used while it is mounted). */
		sharesRoot?: string;
		mountinfo?: () => Promise<string>;
		/** Tests: the disk of the archive folder, and the folders of neo on it. */
		statfs?: NonNullable<PathDeps["statfs"]>;
		systemPaths?: string[];
	};
	/** The stacks service, for the change of Immich's stack when Photos move. Absent: such a change is made by hand. */
	stacks?: StackOps;
	/** Tests: what is looked at before a move (the sizes, the room, whether two folders are on one file system). */
	moveDeps?: (real: MoveDeps) => MoveDeps;
	/** Where the journals of moves are kept; `/var/lib/neo/storage-move` by default. */
	moveRoot?: string;
	/** Tests: the folders of the Google Photos import (its Takeout and its copy), instead of those the import has stored. */
	takeoutFolders?: () => string[] | Promise<string[]>;
	/** Waits of a scheduled run that found Apple or the network down (tests shorten them). */
	retryMs?: readonly number[];
	/** The heads-up before a scheduled run (the notification service, or a stand-in in tests). None: it starts at once. */
	announce?: Announcer;
}

/** The item kind, its jobs and the service of the panel. */
export function wireICloud(w: ICloudWiring): ICloudService {
	const homeRoot = w.mock?.homeRoot;
	const home: HomeAccess | undefined = w.home
		? {
				...w.home,
				...(homeRoot
					? { hostPath: (path: string) => join(homeRoot, path) }
					: {}),
			}
		: undefined;
	let paths: PathDeps = { roots: DEFAULT_ROOTS, ...(home ? { home } : {}) };
	if (w.mock) {
		w.docker.runOnce = mockICloudRunOnce(w.docker.runOnce);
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
	}
	const account = new ICloudAccount(w.db, w.secrets, w.clock);
	const folders: RunFolderDeps = {
		paths,
		layout: w.layout ?? (() => EMPTY_STORAGE_LAYOUT),
		neoUser: userOfProcess(),
		// the mock host has no such group: its jobs run in the server's own process
		stacksGid:
			w.stacksGid ??
			(w.mock
				? async () => process.getgid?.() ?? null
				: () => groupId("neo-stacks")),
	};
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
			folders,
			clock: w.clock,
		}),
	);
	// the Takeout's folders (its source and its copy), which an archive must not be in or around; read when a folder is chosen
	const takeoutStore = new TakeoutStore(w.db, w.clock);
	const takeoutRoots = {
		local:
			w.mock?.takeoutLocalRoot && existsSync(w.mock.takeoutLocalRoot)
				? realpathSync(w.mock.takeoutLocalRoot)
				: TAKEOUT_ROOTS.local,
		shares: w.mock?.sharesRoot ?? TAKEOUT_ROOTS.shares,
	};
	const takeoutFolders =
		w.takeoutFolders ??
		(async () => {
			const settings = takeoutStore.settings();
			if (!settings) return [];
			const deps = {
				roots: takeoutRoots,
				...(paths.home ? { home: paths.home } : {}),
			};
			const found = await Promise.all(
				[settings.source, settings.archive].map((l) =>
					pathOf(deps, l).catch(() => null),
				),
			);
			return found.filter((p): p is string => p !== null);
		});
	const service = new ICloudService({
		account,
		jobs: w.jobs,
		paths,
		folders,
		takeoutFolders,
		storage: w.storage,
		docker: w.docker,
		repositoryDir: w.repositoryDir,
		announce: w.announce,
	});
	const journalRoot = w.moveRoot ?? MOVE_ROOT;
	service.move = new ICloudMover({
		db: w.db,
		clock: w.clock,
		account,
		jobs: w.jobs,
		paths,
		folders,
		docker: w.docker,
		storage: w.storage,
		stacks: w.stacks,
		moveDeps: (w.moveDeps ?? ((real: MoveDeps) => real))(
			createMoveDeps({ home: paths.home?.files, journalRoot }),
		),
		reader: fsReader,
		journalRoot,
		prepare: (target) => service.prepareTarget(target),
		today: () => today(w.zone(), w.clock()),
		takeoutReadsArchive: () => takeoutStore.settings() !== null,
	});
	return service;
}

/** The journals of moves: neod's own state, below its state folder (not a fixed path of anybody else's). */
export const MOVE_ROOT = "/var/lib/neo/storage-move";

/** `YYYYMMDD` of an instant in a time zone. */
export function today(zone: string, at: number): string {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(at);
	return parts.replaceAll("-", "");
}

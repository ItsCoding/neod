import { existsSync } from "node:fs";
import { join } from "node:path";
import { stackItemId } from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobService } from "../../jobs/service.js";
import type { StackRow } from "../../stacks/store.js";
import type { DockerBackupService } from "../docker/service.js";
import type { BackupService } from "../engine.js";
import { createFolderDriver } from "../folders/driver.js";
import type { RealPath } from "../folders/paths.js";
import { icloudWriting } from "../icloud/driver.js";
import type { BackupScheduler } from "../scheduler.js";
import { takeoutWriting } from "../takeout/busy.js";
import { createMachineDriver } from "./drivers/machine.js";
import { NeoDriver } from "./drivers/neo.js";
import { createStackDriver } from "./drivers/stack.js";
import { ItemsService } from "./service.js";

export interface BackupItemsWiring {
	db: Db;
	clock: () => number;
	zone: () => string;
	jobs: JobService;
	/** VM backups, when this host has them. */
	backups?: BackupService | undefined;
	/** Docker backups and the one repository, when this host has them. */
	dockerBackups?: DockerBackupService | undefined;
	stacks?: { byId(id: string): StackRow | null } | undefined;
	scheduler?: BackupScheduler | undefined;
	/** Where restored copies of folders go (`/var/lib/neo/restored`; Files shows it). */
	restoredRoot: string;
	/** Where a folder really leads (tests give their own; the real `realpath` otherwise). */
	realpath?: RealPath | undefined;
	onError?: (what: string, error: unknown) => void;
}

/**
 * Builds the items layer from the services this host has: machines when it has VM backups, stacks and host folders when it has the
 * Docker backups' repository, neo itself always (its own backup attaches in milestone B2). Other servers register their kind later.
 */
export function wireBackupItems(w: BackupItemsWiring): ItemsService {
	const items = new ItemsService({
		db: w.db,
		clock: w.clock,
		zone: w.zone,
		jobs: w.jobs,
		restic: w.dockerBackups,
		jobLog: (jobId, line) => w.jobs.appendLog(jobId, line),
		...(w.onError ? { onError: w.onError } : {}),
	});
	// the pre-update snapshots of a stack that an update dropped: what the stack keeps changed
	if (w.dockerBackups)
		w.dockerBackups.onForgot = (stackId) =>
			items.space.request(stackItemId(stackId));
	if (w.backups)
		items.registerKind(
			createMachineDriver({ backups: w.backups, clock: w.clock }),
		);
	if (w.dockerBackups && w.stacks)
		items.registerKind(
			createStackDriver({
				db: w.db,
				clock: w.clock,
				docker: w.dockerBackups,
				jobs: w.jobs,
				stacks: w.stacks,
				restoredRoot: w.restoredRoot,
				freeName: (base) => freeFolderName(w.restoredRoot, base),
				...(w.onError ? { onError: w.onError } : {}),
			}),
		);
	items.neo = new NeoDriver(items.store, items.ledger);
	items.registerKind(items.neo);
	if (w.dockerBackups)
		items.registerKind(
			createFolderDriver({
				clock: w.clock,
				zone: w.zone,
				jobs: w.jobs,
				store: items.store,
				ledger: items.ledger,
				restic: w.dockerBackups,
				groupDefaults: () => items.defaults.get("folders-servers"),
				restoredRoot: w.restoredRoot,
				writing: (paths) =>
					icloudWriting(w.jobs, paths) || takeoutWriting(w.jobs, paths),
				...(w.realpath ? { realpath: w.realpath } : {}),
			}),
		);
	if (w.scheduler) items.attachScheduler(w.scheduler);
	return items;
}

/** `base`, or `base-2`, `base-3`, … : a name that is not taken in the restore area yet. */
function freeFolderName(root: string, base: string): string {
	let name = base;
	for (let n = 2; existsSync(join(root, name)); n += 1) name = `${base}-${n}`;
	return name;
}

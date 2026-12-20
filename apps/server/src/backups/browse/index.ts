import type { DockerDriver } from "@neo/host";
import type { Db } from "../../db/open.js";
import type { JobService } from "../../jobs/service.js";
import type { StackRow } from "../../stacks/store.js";
import type { DockerBackupService } from "../docker/service.js";
import type { RealPath } from "../folders/paths.js";
import type { ItemsService } from "../items/service.js";
import { FilesRestore } from "./plan.js";
import { BrowseService } from "./service.js";

export interface BrowseWiring {
	items: ItemsService;
	/** The one repository's service. A host without it has no backups to browse. */
	restic: DockerBackupService | undefined;
	docker: Pick<DockerDriver, "runOnceStream">;
	jobs: JobService;
	db: Db;
	clock: () => number;
	zone: () => string;
	stacks: { byId(id: string): StackRow | null } | undefined;
	projectDirOf(row: StackRow): string;
	/** Where restored copies go (`/var/lib/neo/restored`). */
	restoredRoot: string;
	realpath?: RealPath;
	/** Per-snapshot indexes of the folders of backups (see `BrowseDeps.index`); absent: every folder is listed on its own. */
	index?: { dir?: string; maxEntries?: number; maxBytes?: number };
	onError?: (what: string, error: unknown) => void;
}

/**
 * Gives the items layer its Browse, downloads, "what changed" and the restore of single files (milestone B4). Returns the service
 * the download route uses, and the function that takes it away again; undefined on a host without a repository.
 */
export function attachBrowse(
	w: BrowseWiring,
): { service: BrowseService; detach: () => void } | undefined {
	if (!w.restic) return undefined;
	const stacks = w.stacks ?? { byId: () => null };
	const service = new BrowseService({
		items: w.items,
		restic: w.restic,
		docker: w.docker,
		stacks,
		projectDirOf: w.projectDirOf,
		clock: w.clock,
		...(w.realpath ? { realpath: w.realpath } : {}),
		...(w.index ? { index: w.index } : {}),
		...(w.onError ? { onError: w.onError } : {}),
	});
	// a backup that succeeded: its snapshot gets its index in the background, so that the first browse is already fast
	const unsubscribe = w.index
		? w.items.onEvent((event) => {
				if (event.type !== "run-finished" || event.run?.result !== "succeeded")
					return;
				const snapshotId = event.run.snapshotId;
				if (snapshotId)
					service.prewarm(event.itemId, snapshotId).catch((error) => {
						w.onError?.(
							"the index of a new backup could not be started",
							error,
						);
					});
			})
		: undefined;
	const files = new FilesRestore({
		items: w.items,
		restic: w.restic,
		jobs: w.jobs,
		db: w.db,
		clock: w.clock,
		zone: w.zone,
		restoredRoot: w.restoredRoot,
		stacks,
		...(w.realpath ? { realpath: w.realpath } : {}),
	});
	w.items.browse = service;
	w.items.files = files;
	return {
		service,
		detach: () => {
			unsubscribe?.();
			if (w.items.browse === service) w.items.browse = undefined;
			if (w.items.files === files) w.items.files = undefined;
		},
	};
}

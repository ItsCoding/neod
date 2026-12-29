import type { HelperClient } from "@neo/host";
import type { Db } from "../../db/open.js";
import type { JobImpl, JobService } from "../../jobs/service.js";
import { createDiskAttachJob } from "./attach-job.js";
import { headerShare } from "./header-copy.js";
import { DataDisks } from "./service.js";
import { DataDiskStore } from "./store.js";

// The data disks, put together: the table, the job `disk.attach` and the service `disk.data.*` uses.

export interface DataDisksWiringDeps {
	db: Db;
	helper: HelperClient;
	jobs: Pick<JobService, "register" | "start" | "activeParams">;
	clock: () => number;
	log: (line: string) => void;
	onError: (what: string, error: unknown) => void;
	/** Why no disk may be set up now (neod is being updated), or null. */
	blocked?: () => string | null;
	/** How long what has a disk open may take to close it (tests). */
	closeMs?: number;
}

export function createDataDisks(deps: DataDisksWiringDeps): DataDisks {
	const store = new DataDiskStore(deps.db);
	const share = () => headerShare(deps.db);
	deps.jobs.register(
		createDiskAttachJob({
			helper: deps.helper,
			store,
			clock: deps.clock,
			headerShare: share,
		}) as JobImpl<unknown>,
	);
	return new DataDisks({ ...deps, store, headerShare: share });
}

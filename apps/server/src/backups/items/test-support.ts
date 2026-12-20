import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JobImpl } from "../../jobs/service.js";
import {
	type DockerBackupRig,
	dockerBackupRig,
} from "../docker/test-support.js";
import {
	createFolderBackupJob,
	createFolderRestoreJob,
} from "../folders/jobs.js";
import type { RealPath } from "../folders/paths.js";
import type { ItemsService } from "./service.js";
import { wireBackupItems } from "./wiring.js";

export interface ItemsRig {
	rig: DockerBackupRig;
	items: ItemsService;
	/**
	 * A folder that stands for a folder of the host. It is below this repository, not in the system's temporary folder, which is a
	 * place no folder item may read (`/tmp`).
	 */
	hostDir: string;
	restoredRoot: string;
	/** Where the fake `realpath` sends a path (identity when not set): the link a test puts in a folder. */
	links: Map<string, string>;
	/** Makes a folder with files below `hostDir` and returns its path. */
	folder(name: string, files: Record<string, string>): string;
	close(): Promise<void>;
}

/** The Docker backup rig with the repository made, the folder jobs registered and the items layer wired on top. */
export async function itemsRig(
	opts: { repository?: boolean; withStacks?: boolean } = {},
): Promise<ItemsRig> {
	const hostDir = mkdtempSync(join(process.cwd(), "node_modules", ".neo-b1-"));
	const holder: { rig?: DockerBackupRig } = {};
	const jobDeps = () => (holder.rig as DockerBackupRig).jobDeps;
	const rig = await dockerBackupRig({
		extraJobs: [
			createFolderBackupJob(jobDeps) as JobImpl<unknown>,
			createFolderRestoreJob(jobDeps) as JobImpl<unknown>,
		],
	});
	holder.rig = rig;
	if (opts.repository !== false) await rig.setUp();
	const links = new Map<string, string>();
	const restoredRoot = join(hostDir, "restored");
	rig.jobDeps.restoredRoot = restoredRoot;
	const realpath: RealPath = async (path) => links.get(path) ?? path;
	const items = wireBackupItems({
		db: rig.h.db,
		clock: () => rig.h.now.value,
		zone: () => rig.zone.value,
		jobs: rig.h.jobs,
		dockerBackups: rig.service,
		stacks: opts.withStacks === false ? undefined : rig.h.service.store,
		restoredRoot,
		realpath,
		onError: () => {},
	});
	return {
		rig,
		items,
		hostDir,
		restoredRoot,
		links,
		folder(name, files) {
			const dir = join(hostDir, name);
			mkdirSync(dir, { recursive: true });
			for (const [file, text] of Object.entries(files)) {
				mkdirSync(join(dir, file, ".."), { recursive: true });
				writeFileSync(join(dir, file), text);
			}
			return dir;
		},
		async close() {
			items.stop();
			await rig.close();
			rmSync(hostDir, { recursive: true, force: true });
		},
	};
}

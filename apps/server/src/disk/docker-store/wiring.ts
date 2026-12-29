import type { HostDrivers } from "@neo/host";
import type { Filesystem } from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobImpl, JobService } from "../../jobs/service.js";
import { dockerHoldGuard, holdDriver } from "./hold.js";
import { createDockerStoreMoveJob } from "./move-job.js";
import { DockerStore, type DockerStoreDeps } from "./service.js";

/** The file system of `/var/lib` on this server: the encrypted one where there is a state lock. */
export function systemRoomOf(
	list: readonly Filesystem[],
): { total: number; free: number } | null {
	const local = list.filter((f) => f.kind === "local");
	const at =
		local.find((f) => f.mount === "/srv/neo-state") ??
		["/var/lib", "/var", "/"]
			.map((mount) => local.find((f) => f.mount === mount))
			.find((f) => f !== undefined);
	return at ? { total: at.sizeBytes, free: at.freeBytes } : null;
}

/** Docker's store with what it needs of the app: its job, and the hold on everything else that asks Docker for something. */
export function createDockerStore(
	deps: Omit<DockerStoreDeps, "helper" | "docker" | "jobs" | "systemRoom"> & {
		db: Db;
		host: Pick<HostDrivers, "helper" | "docker">;
		jobs: JobService;
		filesystems: () => Promise<Filesystem[]>;
	},
): DockerStore {
	const { host, filesystems, ...rest } = deps;
	const store: DockerStore = new DockerStore({
		...rest,
		helper: host.helper,
		docker: holdDriver(host.docker, () => store.held()),
		systemRoom: async () => systemRoomOf(await filesystems()),
	});
	deps.jobs.register(createDockerStoreMoveJob(() => store) as JobImpl<unknown>);
	deps.jobs.addStartGuard(dockerHoldGuard(() => store.held()));
	return store;
}

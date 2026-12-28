import type { DockerDriver } from "@neo/host";
import { type DataSlot, dataDiskPath } from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { DiskUse } from "../../disk/data-disks/service.js";
import { StackDataStore } from "./store.js";

/**
 * What a data disk is asked about apps by a command on the server's shell, which has the database and Docker and nothing else. A
 * container that runs with something of the disk keeps it in use. Where Docker does not answer, nothing that runs can be named.
 */
export function appsOnDisk(
	db: Db,
	docker: Pick<DockerDriver, "containers">,
): Required<DiskUse> {
	const data = new StackDataStore(db);
	return {
		async usedBy(slot) {
			const root = dataDiskPath(slot);
			const kept = data.appsOn(slot);
			const running = await docker.containers({ all: false }).catch(() => []);
			const names = running.flatMap((c) => {
				const name = c.project ? `stack ${c.project}` : c.name;
				const uses =
					kept.includes(name) ||
					c.mounts?.some(
						(m) => m.source === root || m.source.startsWith(`${root}/`),
					);
				return uses ? [name] : [];
			});
			return [...new Set(names)];
		},
		keptOn: async (slot) => data.appsOn(slot),
	};
}

import type { DataDiskView } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { DRIVES_KEY } from "../drives/queries";

export const DATA_DISKS_KEY = ["disk", "data"] as const;
/** What keeps things on them: it asks Docker and the machines, so less often. */
export const DATA_DISK_USES_KEY = ["disk", "data-uses"] as const;
/** A disk that is pulled out or comes back shows within this long, while the page is in front. */
const DATA_DISKS_MS = 5_000;
const USES_MS = 30_000;

/** What changes when a data disk is set up, stopped or connected. */
export const AFTER_DISK_WORK = [
	DATA_DISKS_KEY,
	DATA_DISK_USES_KEY,
	DRIVES_KEY,
	["disk", "docker"],
	["disk", "filesystems"],
	["files"],
	["attention"],
] as const;

/**
 * The data disks of this server. `on` is false where they are not asked for; a network that is kept out of Settings, which
 * they are judged by, does not ask either.
 */
export function useDataDisks(on = true) {
	const allowed = mayOpen(useAccess()?.levels, "settings");
	return useQuery({
		queryKey: DATA_DISKS_KEY,
		queryFn: () => trpcClient.disk.data.list.query(),
		refetchInterval: useInFrontInterval(DATA_DISKS_MS, DATA_DISKS_KEY),
		enabled: on && allowed,
		retry: false,
	});
}

export function useDataDiskUses(on: boolean) {
	return useQuery({
		queryKey: DATA_DISK_USES_KEY,
		queryFn: () => trpcClient.disk.data.uses.query(),
		refetchInterval: useInFrontInterval(USES_MS, DATA_DISK_USES_KEY),
		enabled: on,
		retry: false,
	});
}

export function useRefreshDataDisks() {
	const queryClient = useQueryClient();
	return () =>
		Promise.all(
			AFTER_DISK_WORK.map((queryKey) =>
				queryClient.invalidateQueries({ queryKey }),
			),
		);
}

/** Files can be read from it and written to it. */
export const isReady = (disk: Pick<DataDiskView, "state">): boolean =>
	disk.state === "ready";

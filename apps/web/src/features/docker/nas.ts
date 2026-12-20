import type { NasMount } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { MOUNTS_KEY } from "@/features/disk/storage/queries";
import { type RouterOutputs, trpcClient } from "@/lib/trpc";

export type NasShare = NasMount;

/**
 * Shares usable for Docker (purpose `docker`); only asked for when `docker.nas` is on. The cache key is the Storage
 * page's, so adding, changing or removing a share there refreshes the picker here, and the other way round.
 */
export function useDockerShares(enabled: boolean) {
	return useQuery({
		queryKey: MOUNTS_KEY,
		queryFn: () => trpcClient.storage.mounts.list.query(),
		select: (mounts) => mounts.filter((s) => s.purposes.includes("docker")),
		enabled,
		retry: false,
	});
}

export const browseShare = (
	name: string,
	rel: string,
): Promise<RouterOutputs["storage"]["mounts"]["browse"]> =>
	trpcClient.storage.mounts.browse.query({ name, rel });

export const isOnline = (s: NasShare) => s.status.state === "mounted";
export const shareLabel = (s: NasShare) => s.spec.name;

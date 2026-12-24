import type { VolumePlace } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useAccess } from "@/features/access/useAccess";
import { volumesKey } from "@/features/docker/queries";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";

// apart from `volumesKey`: what is under that one is rewritten as a list of Docker volumes
export const volumePlacesKey = ["docker", "volume-places"] as const;

// sent alone: a batch answers when its last call does, and only a call of its own is closed by an abort
const ALONE = { context: { skipBatch: true } };

/** Docker is on and this network may at least see it; undefined while the server has not said. */
export function useVolumesOn(): boolean | undefined {
	const features = useFeatures();
	const level = useAccess()?.levels?.docker;
	if (level === "hidden") return false;
	return features?.includes("docker");
}

/** This server's volumes by owner. No polling. */
export function useVolumePlaces() {
	return useQuery<VolumePlace[]>({
		queryKey: volumePlacesKey,
		queryFn: () => trpcClient.docker.volumes.places.query(undefined, ALONE),
		enabled: useVolumesOn() === true,
		staleTime: 60_000,
		retry: false,
		refetchOnWindowFocus: false,
	});
}

/** The sizes by volume name: Docker walks every volume for them, so they are asked for only where they are shown. */
export function useVolumeSizes(): Map<string, number | null> {
	const volumes = useQuery({
		queryKey: volumesKey,
		queryFn: () => trpcClient.docker.volumes.list.query(undefined, ALONE),
		staleTime: 5 * 60_000,
		retry: false,
		refetchOnWindowFocus: false,
	});
	return new Map((volumes.data ?? []).map((v) => [v.name, v.sizeBytes]));
}

import { type NasMount, neoFolder, type StorageLayout } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { LAYOUT_KEY, MOUNTS_KEY } from "@/features/disk/storage/queries";
import { type RouterOutputs, trpcClient } from "@/lib/trpc";

export type NasShare = NasMount;

/** The storage rule's layout (neod's share and the box folders), asked for only while a stack's NAS folder is picked. */
export function useStorageLayout(enabled: boolean) {
	return useQuery({
		queryKey: LAYOUT_KEY,
		queryFn: () => trpcClient.storage.layout.get.query(),
		enabled,
		retry: false,
	});
}

/**
 * The folder a stack's data suggests on neod's share: `<box folder>/docker/<stack>` of this box. Null without a neo share or when
 * the stack name is not a plain folder name.
 */
export function stackFolderSuggestion(
	layout: StorageLayout | undefined,
	stack: string,
): { share: string; rel: string } | null {
	if (!layout) return null;
	try {
		const folder = neoFolder(layout, "local", "docker", stack);
		return folder ? { share: folder.share, rel: folder.folder } : null;
	} catch {
		return null;
	}
}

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

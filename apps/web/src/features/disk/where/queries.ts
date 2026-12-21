import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { WHERE_KEY } from "../storage/queries";

/** Every folder neod uses and who uses it. Refreshed when the page opens and after a change of roles. */
export function useWhere() {
	return useQuery({
		queryKey: WHERE_KEY,
		queryFn: () => trpcClient.storage.where.list.query(),
	});
}

/**
 * Whether the box folder on neod's share can be renamed: "empty" when it is missing or holds nothing, "used" when files are in it,
 * "unknown" when the share cannot be read (not mounted, not answering). Only "empty" allows the rename.
 */
export type BoxFolderState = "empty" | "used" | "unknown";

export function useBoxFolderState(share: string | null, box: string) {
	return useQuery({
		queryKey: ["storage", "box-folder", share, box],
		enabled: share !== null,
		retry: false,
		queryFn: async (): Promise<BoxFolderState> => {
			if (share === null) return "unknown";
			try {
				const top = await trpcClient.storage.mounts.browse.query({
					name: share,
					rel: "",
				});
				if (!top.some((entry) => entry.name === box)) return "empty";
				const inside = await trpcClient.storage.mounts.browse.query({
					name: share,
					rel: box,
				});
				return inside.length === 0 ? "empty" : "used";
			} catch {
				return "unknown";
			}
		},
	});
}

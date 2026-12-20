import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

export const DRIVES_KEY = ["disk", "drives"] as const;

/** A drive plugged in or taken out shows within this long, and only while the page is in front. */
const DRIVES_MS = 5_000;

export function useDrives() {
	return useQuery({
		queryKey: DRIVES_KEY,
		queryFn: () => trpcClient.disk.drives.query(),
		refetchInterval: useInFrontInterval(DRIVES_MS, DRIVES_KEY),
	});
}

import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

/** The features the server has built and switched on (`features.list`); undefined while it loads. Same key as the app shell. */
export function useFeatures() {
	return useQuery({
		queryKey: ["features"],
		queryFn: () => trpcClient.features.list.query(),
	}).data;
}

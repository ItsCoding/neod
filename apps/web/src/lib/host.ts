import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

/** Who the host is (`host.info`). `data` is undefined while it loads or when the call fails. */
export function useHostInfo() {
	return useQuery({
		queryKey: ["host", "info"],
		queryFn: () => trpcClient.host.info.query(),
	});
}

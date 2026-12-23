import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

export const hostInfoKey = ["host", "info"] as const;

/** What this server is called on screen: the name the owner gave it, else its host name. The network name stays `hostname`. */
export const panelName = (info: { name?: string; hostname: string }): string =>
	info.name ?? info.hostname;

/** Who the host is (`host.info`). `data` is undefined while it loads or when the call fails. */
export function useHostInfo() {
	return useQuery({
		queryKey: hostInfoKey,
		queryFn: () => trpcClient.host.info.query(),
	});
}

import type { TunnelConfigView } from "@neo/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { cloudflareKey } from "@/features/docker/queries";
import {
	cloudflareConfigKey,
	hostnamesKey,
	idpsKey,
} from "@/features/docker/tunnel";
import { trpcClient } from "@/lib/trpc";

export {
	useIdentityProviders,
	useTunnelStatus,
} from "@/features/docker/tunnel";

export const configKey = cloudflareConfigKey;
export const logsKey = ["settings", "cloudflare", "logs"] as const;

/** `cloudflare.config`: the ingress list neo keeps in Cloudflare. */
export function useTunnelConfig(enabled: boolean) {
	return useQuery({
		queryKey: configKey,
		queryFn: (): Promise<TunnelConfigView> =>
			trpcClient.cloudflare.config.query(),
		enabled,
	});
}

/** The tail of cloudflared's log, read while the dialog is open. */
export function useCloudflaredLogs(open: boolean) {
	return useQuery({
		queryKey: logsKey,
		queryFn: () => trpcClient.cloudflare.logs.query({ lines: 300 }),
		enabled: open,
		refetchInterval: open ? 4_000 : false,
		gcTime: 0,
	});
}

/** After anything that changes the tunnel, the token, the policy or the panel. */
export function refreshCloudflare(queryClient: QueryClient) {
	return Promise.all([
		queryClient.invalidateQueries({ queryKey: cloudflareKey }),
		queryClient.invalidateQueries({ queryKey: hostnamesKey }),
		queryClient.invalidateQueries({ queryKey: configKey }),
		queryClient.invalidateQueries({ queryKey: idpsKey }),
	]);
}

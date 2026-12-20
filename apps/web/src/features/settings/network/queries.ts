import type { DnsStatus, GatewayStatus, TailscaleStatus } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval, useRefetchOnFront } from "@/lib/visible-interval";
import { errorText } from "../format";

export const tailscaleKey = ["network", "tailscale"] as const;
export const gatewayKey = ["network", "gateway"] as const;
export const dnsKey = ["network", "dns"] as const;

/** The Tailscale daemon's state. Read-only; a logged-out daemon is an answer. */
export function useTailscaleStatus(enabled = true) {
	return useQuery<TailscaleStatus>({
		queryKey: tailscaleKey,
		queryFn: () => trpcClient.network.tailscale.status.query(),
		enabled,
		refetchInterval: useInFrontInterval(15_000, tailscaleKey),
	});
}

/** Caddy, the certificate and the token. Polls faster while a certificate is on its way. */
export function useGatewayStatus(enabled = true) {
	const front = useRefetchOnFront(gatewayKey);
	return useQuery<GatewayStatus>({
		queryKey: gatewayKey,
		queryFn: () => trpcClient.network.gateway.status.query(),
		enabled,
		refetchInterval: (query) =>
			front
				? query.state.data?.certificate.state === "pending"
					? 2_000
					: 15_000
				: false,
	});
}

export function useDnsStatus(enabled = true) {
	return useQuery<DnsStatus>({
		queryKey: dnsKey,
		queryFn: () => trpcClient.network.dns.status.query(),
		enabled,
		refetchInterval: useInFrontInterval(15_000, dnsKey),
	});
}

/**
 * Saves the whole list of routes this host advertises to the tailnet (an empty list clears it). Needs a signed-in session: the
 * confirm dialog opens when the server asks for a confirmation (a cancelled dialog is no error). `previous` is the list the
 * client built `routes` from: the server refuses when the host's list is another one by now. The controls stay locked
 * (`pending`) until the status the server answers with is in the query cache, so the next change is built from the new
 * list; after a refusal they stay locked until the status is read again. `save` answers whether the server took the
 * list; its refusal is in `error`. A caller that sits in a confirm dialog passes `rethrow`: a refusal (or the cancelled password
 * step) is thrown too, so the dialog stays open and shows the reason.
 */
export function useSetAdvertisedRoutes() {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const save = async (
		routes: string[],
		previous: string[],
		{ rethrow = false }: { rethrow?: boolean } = {},
	): Promise<boolean> => {
		setError(null);
		setPending(true);
		try {
			const fresh = await retryAfterConfirm(() =>
				trpcClient.network.tailscale.setRoutes.mutate({ routes, previous }),
			);
			// A poll that started before the save must not put the old list back over the new one.
			await queryClient.cancelQueries({ queryKey: tailscaleKey });
			queryClient.setQueryData(tailscaleKey, fresh);
			setPending(false);
			void queryClient.invalidateQueries({ queryKey: tailscaleKey });
			return true;
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) {
				setPending(false);
				if (rethrow) throw cause;
				return false;
			}
			setError(errorText(cause));
			// The list on screen may be the stale one (a refusal because it changed): read it again before unlocking.
			await queryClient.invalidateQueries({ queryKey: tailscaleKey });
			setPending(false);
			if (rethrow) throw cause;
			return false;
		}
	};
	return { save, pending, error };
}

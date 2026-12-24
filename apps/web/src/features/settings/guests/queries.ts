import { useQuery } from "@tanstack/react-query";
import { useAppLogin } from "@/features/app-access/queries";
import { trpcClient } from "@/lib/trpc";
import { guestsApi } from "./api";

/** Never persisted (no `meta`): names and e-mails live only in memory. An invitation link is in no query at all. */
export const guestsKey = ["guests"] as const;
export const guestListKey = [...guestsKey, "list"] as const;
export const guestAppsKey = [...guestsKey, "apps"] as const;

export function useGuests(enabled = true) {
	const appLogin = useAppLogin();
	return useQuery({
		queryKey: guestListKey,
		queryFn: () => guestsApi().list.query(),
		enabled: appLogin && enabled,
	});
}

export const ownerKey = ["app-login", "owner"] as const;

/** What apps are told about the owner. */
export function useOwner() {
	const appLogin = useAppLogin();
	return useQuery({
		queryKey: ownerKey,
		queryFn: () => trpcClient.appLogin.owner.get.query(),
		enabled: appLogin,
	});
}

export function useGuestApps(enabled = true) {
	const appLogin = useAppLogin();
	return useQuery({
		queryKey: guestAppsKey,
		queryFn: () => guestsApi().apps.query(),
		enabled: appLogin && enabled,
	});
}

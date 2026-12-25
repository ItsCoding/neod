import type { SignInList } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";

/** Under this key stands everything about who may open an address; invalidating it refreshes all of it. */
export const signInListKey = ["network", "gateway", "sign-in"] as const;

export const signInAddressKey = (routeId: string) =>
	[...signInListKey, "address", routeId] as const;

/** Whether the screens of signing in to apps are shown at all; false while the features load. */
export function useAppLogin(): boolean {
	const features = useFeatures();
	return Boolean(
		features?.includes("app-login") && features.includes("gateway"),
	);
}

/** Every address with its sign-in. Not asked while the feature is off. */
export function useSignInQuery() {
	const enabled = useAppLogin();
	return useQuery({
		queryKey: signInListKey,
		queryFn: (): Promise<SignInList> =>
			trpcClient.network.gateway.route.list.query(),
		enabled,
	});
}

export function useSignInList(): SignInList | undefined {
	return useSignInQuery().data;
}

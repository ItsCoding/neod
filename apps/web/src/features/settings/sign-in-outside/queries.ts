import { useQuery } from "@tanstack/react-query";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { outsideOn } from "./model";

/** Never persisted (no `meta`). A secret of an app is in no query at all. */
export const outsideKey = ["sign-in-provider"] as const;

export function useOutside() {
	const features = useFeatures();
	return useQuery({
		queryKey: outsideKey,
		queryFn: () => trpcClient.signInProvider.status.query(),
		enabled: features !== undefined && outsideOn(features),
	});
}

/**
 * What is at Cloudflare for the app "Cloudflare"; null: nothing to say. Under `outsideKey`, so that each change reads it
 * again. neod asks Cloudflare for it, so it is not read again just because the window is looked at.
 */
export function useCloudflareMethod(enabled: boolean) {
	return useQuery({
		queryKey: [...outsideKey, "cloudflare"],
		queryFn: () => trpcClient.signInProvider.cloudflareMethod.query(),
		enabled,
		retry: false,
		staleTime: 60_000,
		refetchOnWindowFocus: false,
	});
}

export type Outside = NonNullable<ReturnType<typeof useOutside>["data"]>;
export type OutsideApp = Outside["apps"][number];

/** The apps outside a guest was given. */
export const appsOfGuest = (status: Outside | undefined, guestId: string) =>
	(status?.apps ?? []).filter((app) => app.people.includes(guestId));

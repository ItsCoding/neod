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

export type Outside = NonNullable<ReturnType<typeof useOutside>["data"]>;
export type OutsideApp = Outside["apps"][number];

/** The apps outside a guest was given. */
export const appsOfGuest = (status: Outside | undefined, guestId: string) =>
	(status?.apps ?? []).filter((app) => app.people.includes(guestId));

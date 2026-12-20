import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useCover } from "@/lib/signed-out";
import { useWindowVisible } from "@/lib/window";

const subscribe = (onChange: () => void) => {
	document.addEventListener("visibilitychange", onChange);
	return () => document.removeEventListener("visibilitychange", onChange);
};
const tabVisible = () => document.visibilityState !== "hidden";

/**
 * True while the browser tab is shown and the window this page runs in (Desktop window, phone app) is not minimized or in the
 * background, and the signed-out sign-in is not over the desktop: the session is gone, so a poll behind the cover would only
 * answer 401 again and again.
 */
export function useInFront(): boolean {
	const tab = useSyncExternalStore(subscribe, tabVisible, () => true);
	const hosted = useWindowVisible();
	const covered = useCover() !== null;
	return tab && hosted && !covered;
}

/**
 * A `refetchInterval` that runs only while the page is in front (design rule 4): `ms` while the tab and the hosting window are
 * shown, `false` while either is hidden or minimized. Pass the query's key as `refetchKey` to read it once, if it is stale, when
 * the page returns to the front (a changed interval does not do that by itself).
 *
 * ```ts
 * const interval = useInFrontInterval(15_000, key);
 * useQuery({ queryKey: key, queryFn, refetchInterval: interval });
 * // a variable interval: refetchInterval: (query) => (front ? pick(query) : false)  with  const front = useRefetchOnFront(key);
 * ```
 */
export function useInFrontInterval(
	ms: number,
	refetchKey?: QueryKey,
): number | false {
	return useRefetchOnFront(refetchKey) ? ms : false;
}

/**
 * Reads the query `refetchKey` once, if it is stale, when the page returns to the front, and returns whether it is in front. For a
 * variable `refetchInterval` (use it instead of `useInFront`):
 * `const front = useRefetchOnFront(key); refetchInterval: (query) => (front ? pick(query) : false)`.
 */
export function useRefetchOnFront(refetchKey?: QueryKey): boolean {
	const front = useInFront();
	const queryClient = useQueryClient();
	const wasFront = useRef(front);
	useEffect(() => {
		if (front && !wasFront.current && refetchKey)
			void queryClient.refetchQueries({
				queryKey: refetchKey,
				stale: true,
				type: "active",
			});
		wasFront.current = front;
	}, [front, queryClient, refetchKey]);
	return front;
}

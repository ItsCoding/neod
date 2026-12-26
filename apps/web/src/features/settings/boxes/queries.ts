import type { BoxView } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";

export const boxesKey = ["boxes", "list"] as const;

/** Without a live feed the list is read again this often (Home asks; it needs no more than a line). */
const IDLE_MS = 30_000;

/**
 * The boxes: this one first, then the ones that were added. With `watch` the server pushes every change (the page of Settings >
 * Boxes); without it the list is read now and then (the line on Home). `enabled` is false where the feature is off.
 */
export function useBoxes({
	watch = false,
	enabled = true,
}: {
	watch?: boolean;
	enabled?: boolean;
} = {}) {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: boxesKey,
		queryFn: (): Promise<BoxView[]> => trpcClient.boxes.list.query(),
		enabled,
		// A host with no added box is read once (and again when the tab is shown): nothing to keep fresh, and every read from a
		// network that may not use Settings would be a refused call in the audit log.
		refetchInterval: watch
			? false
			: (query) =>
					addedBoxes(query.state.data).length === 0 ? false : IDLE_MS,
	});
	useSharedSubscription<null>(
		enabled && watch ? "boxes.watch" : null,
		(_set, refused) => {
			const subscription = trpcClient.boxes.watch.subscribe(undefined, {
				onData: (items: BoxView[]) => queryClient.setQueryData(boxesKey, items),
				onError: (error: unknown) => {
					// the list stays as it was; the next read or push brings it up to date
					if (neoCode(error) === "FORBIDDEN") refused();
				},
			});
			return () => subscription.unsubscribe();
		},
		null,
	);
	return query;
}

/** The boxes that were added (everything but this one). */
export const addedBoxes = (boxes: readonly BoxView[] | undefined): BoxView[] =>
	(boxes ?? []).filter((box) => box.id !== "local");

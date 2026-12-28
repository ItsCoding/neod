import {
	emptyHomeLayout,
	HOME_LAYOUT_VERSION,
	type HomeLayout,
	type HomePlacement,
	lenientHomeLayout,
	type WidthClass,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";

export const homeLayoutKey = ["home", "layout"] as const;

/** The stored layout of the owner (one entry per width class that was edited); empty until something was saved. */
export function useHomeLayout(enabled = true) {
	return useQuery({
		queryKey: homeLayoutKey,
		enabled,
		queryFn: async (): Promise<HomeLayout> =>
			lenientHomeLayout(await trpcClient.home.layout.get.query()),
	});
}

/**
 * Saving and resetting one width class. The cache is updated at once (the grid does not wait for the server); when the server
 * refuses, the cache goes back to what it was, a toast says so, and `false` is returned so the editor can drop its draft.
 */
export function useLayoutSaver() {
	const queryClient = useQueryClient();
	const toast = useToast();

	const save = useCallback(
		async (
			widthClass: WidthClass,
			placements: HomePlacement[],
		): Promise<boolean> => {
			const previous = queryClient.getQueryData<HomeLayout>(homeLayoutKey);
			const next = previous ?? emptyHomeLayout();
			queryClient.setQueryData<HomeLayout>(homeLayoutKey, {
				...next,
				classes: { ...next.classes, [widthClass]: { placements } },
			});
			try {
				const stored = await trpcClient.home.layout.set.mutate({
					version: HOME_LAYOUT_VERSION,
					widthClass,
					placements,
				});
				queryClient.setQueryData(homeLayoutKey, lenientHomeLayout(stored));
				return true;
			} catch (error) {
				queryClient.setQueryData(homeLayoutKey, previous);
				toast.error("Could not save the layout", error);
				return false;
			}
		},
		[queryClient, toast],
	);

	const reset = useCallback(
		async (widthClass: WidthClass): Promise<boolean> => {
			const previous = queryClient.getQueryData<HomeLayout>(homeLayoutKey);
			const next = previous ?? emptyHomeLayout();
			const { [widthClass]: _gone, ...rest } = next.classes;
			queryClient.setQueryData<HomeLayout>(homeLayoutKey, {
				...next,
				classes: rest,
			});
			try {
				const stored = await trpcClient.home.layout.reset.mutate({
					version: HOME_LAYOUT_VERSION,
					widthClass,
				});
				queryClient.setQueryData(homeLayoutKey, lenientHomeLayout(stored));
				return true;
			} catch (error) {
				queryClient.setQueryData(homeLayoutKey, previous);
				toast.error("Could not reset the layout", error);
				return false;
			}
		},
		[queryClient, toast],
	);

	return useMemo(() => ({ save, reset }), [save, reset]);
}

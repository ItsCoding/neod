import {
	changeFavorites,
	FILE_FAVORITES_MAX,
	type FileFavorite,
	type FileFavoritesChange,
	type FilePlace,
	type FilesHome,
	folderKind,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { sideOf } from "./bulk";
import { homeKey } from "./client";
import { baseName } from "./paths";

/** The home answer with this list as its Favorites, for the screen to show at once. */
export function withFavorites(
	home: FilesHome,
	favorites: FileFavorite[],
): FilesHome {
	const before = home.places.filter((p) => p.group === "favorites");
	const rows = favorites.map((favorite, index): FilePlace => {
		const known = before.find((p) => p.path === favorite.path);
		return {
			...(known ?? {
				kind: home.areas
					? folderKind(favorite.path, home.home, home.areas)
					: "yours",
				available: true,
				reason: null,
				as: sideOf(favorite.path, home.places),
				detach: null,
			}),
			id: favorite.path === home.home ? "home" : `fav:${index}`,
			group: "favorites",
			label: favorite.label,
			path: favorite.path,
		};
	});
	return {
		...home,
		favorites,
		places: [...rows, ...home.places.filter((p) => p.group !== "favorites")],
	};
}

// one change after the other, in the order they were made, whichever part of the page asks
let writing: Promise<void> = Promise.resolve();

/** Favorites of this server, kept there for every device. */
export function useFavorites() {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const toast = useToast();
	return useMemo(() => {
		const shown = () =>
			queryClient.getQueryData<FilesHome>(homeKey)?.favorites ?? [];
		/** Shows the change at once and sends what was done: the server makes it on the list it has then. */
		const change = (done: FileFavoritesChange, said?: string) => {
			const home = queryClient.getQueryData<FilesHome>(homeKey);
			if (home?.favorites)
				queryClient.setQueryData(
					homeKey,
					withFavorites(home, changeFavorites(home.favorites, done)),
				);
			writing = writing.then(async () => {
				try {
					await retry(() => trpcClient.files.favorites.change.mutate(done));
					if (said) toast(said, { kind: "success" });
				} catch (error) {
					if (!isConfirmCancelled(error))
						toast.error("Favorites were not saved", error);
				} finally {
					await queryClient.invalidateQueries({ queryKey: homeKey });
				}
			});
		};
		return {
			/** Folders at a position (the end without one). */
			add(paths: readonly string[], at?: number) {
				const list = shown();
				const fresh = paths.filter((p) => !list.some((f) => f.path === p));
				if (list.length + fresh.length > FILE_FAVORITES_MAX) {
					toast(`Favorites are full (${FILE_FAVORITES_MAX}).`, {
						kind: "info",
					});
					return;
				}
				change(
					{
						op: "add",
						paths: [...paths],
						before: at === undefined ? null : (list[at]?.path ?? null),
					},
					fresh.length === 0
						? undefined
						: fresh.length === 1
							? `Added “${baseName(fresh[0] as string)}” to Favorites`
							: `Added ${fresh.length} folders to Favorites`,
				);
			},
			remove(favorite: FileFavorite) {
				change(
					{ op: "remove", path: favorite.path },
					`Removed “${favorite.label}” from Favorites. The folder stays.`,
				);
			},
			/** One step up (-1) or down (1). */
			step(path: string, by: -1 | 1) {
				const list = shown();
				const at = list.findIndex((f) => f.path === path);
				if (at < 0 || at + by < 0 || at + by >= list.length) return;
				change({ op: "step", path, by });
			},
		};
	}, [queryClient, retry, toast]);
}

export type Favorites = ReturnType<typeof useFavorites>;

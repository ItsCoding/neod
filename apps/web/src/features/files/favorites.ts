import {
	FILE_FAVORITES_MAX,
	type FileFavorite,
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

/** One change of the list, made on the list as the server has it now; null where there is nothing to do. */
type Change = (list: FileFavorite[]) => {
	list: FileFavorite[];
	removed?: string[];
	said?: string;
} | null;

/** `path` moved (or added) to the position `at` of the list; a folder that is in it already is not added twice. */
export function placed(
	list: readonly FileFavorite[],
	paths: readonly string[],
	at = list.length,
): FileFavorite[] {
	const moving = paths.map(
		(path) =>
			list.find((f) => f.path === path) ?? {
				path,
				label: baseName(path).slice(0, 60) || "/",
			},
	);
	const stays = (f: FileFavorite) => !paths.includes(f.path);
	return [
		...list.slice(0, at).filter(stays),
		...moving,
		...list.slice(at).filter(stays),
	];
}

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

// one change after the other, whichever part of the page asks: each sends the whole list
let writing: Promise<void> = Promise.resolve();

/** Favorites of this server, kept there for every device. */
export function useFavorites() {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const toast = useToast();
	return useMemo(() => {
		const change = (make: Change) => {
			const shown = queryClient.getQueryData<FilesHome>(homeKey);
			const now = shown?.favorites && make(shown.favorites);
			if (shown && now)
				queryClient.setQueryData(homeKey, withFavorites(shown, now.list));
			writing = writing.then(async () => {
				try {
					// what another device changed meanwhile is kept: the change is made on the server's list of now
					const fresh = await retry(() => trpcClient.files.home.query());
					const next = make(fresh.favorites ?? []);
					if (!next) return;
					queryClient.setQueryData(homeKey, withFavorites(fresh, next.list));
					await retry(() =>
						trpcClient.files.favorites.set.mutate({
							favorites: next.list,
							removed: next.removed ?? [],
						}),
					);
					if (next.said) toast(next.said, { kind: "success" });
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
				const list = queryClient.getQueryData<FilesHome>(homeKey)?.favorites;
				const fresh = paths.filter((p) => !list?.some((f) => f.path === p));
				if ((list?.length ?? 0) + fresh.length > FILE_FAVORITES_MAX) {
					toast(`Favorites are full (${FILE_FAVORITES_MAX}).`, {
						kind: "info",
					});
					return;
				}
				change((list) => ({
					list: placed(list, paths, at),
					said:
						fresh.length === 0
							? undefined
							: fresh.length === 1
								? `Added “${baseName(fresh[0] as string)}” to Favorites`
								: `Added ${fresh.length} folders to Favorites`,
				}));
			},
			remove(favorite: FileFavorite) {
				change((list) =>
					list.some((f) => f.path === favorite.path)
						? {
								list: list.filter((f) => f.path !== favorite.path),
								removed: [favorite.path],
								said: `Removed “${favorite.label}” from Favorites. The folder stays.`,
							}
						: null,
				);
			},
			/** One step up (-1) or down (1). */
			step(path: string, by: -1 | 1) {
				change((list) => {
					const at = list.findIndex((f) => f.path === path);
					const to = at + by;
					if (at < 0 || to < 0 || to >= list.length) return null;
					return { list: placed(list, [path], by < 0 ? to : to + 1) };
				});
			},
		};
	}, [queryClient, retry, toast]);
}

export type Favorites = ReturnType<typeof useFavorites>;

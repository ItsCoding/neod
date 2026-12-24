import { useQuery } from "@tanstack/react-query";
import { useFilesApi } from "./client";
import { useFilesTarget } from "./target";

/**
 * `files.home` of the place the files are on: the home folder, the places and, for this server, favorites and the folders
 * in use. This server's answer is read again when the tab gets the focus (another device may have changed Favorites, a
 * share may be gone); a machine's or a server's is kept, as each question there is a sign-in.
 */
export function useFilesHome() {
	const api = useFilesApi();
	const target = useFilesTarget();
	return useQuery({
		queryKey: api.homeKey,
		queryFn: api.home,
		staleTime: target ? Number.POSITIVE_INFINITY : 30_000,
		retry: false,
	});
}

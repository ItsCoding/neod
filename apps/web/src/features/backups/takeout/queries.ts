import type {
	TakeoutDuplicateGroupsInput,
	TakeoutDuplicatePage,
	TakeoutDuplicateScope,
	TakeoutDuplicates,
	TakeoutPlanPage,
	TakeoutPlanRowKind,
	TakeoutReportCategory,
	TakeoutReportCursor,
	TakeoutReportFilter,
	TakeoutReportPage,
	TakeoutReportTiles,
	TakeoutSurvey,
	TakeoutView,
} from "@neo/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useRefetchOnFront } from "@/lib/visible-interval";
import type { FolderRoots } from "../icloud/DestinationField";
import { useICloudCall } from "../icloud/queries";

export const TAKEOUT_HREF = "/backups/photos-import";
export const takeoutKey = ["backups", "takeout"] as const;

/** The import and the job that runs now; looked at closely while one does. */
export function useTakeout(enabled = true) {
	const front = useRefetchOnFront(takeoutKey);
	return useQuery({
		queryKey: takeoutKey,
		enabled,
		queryFn: (): Promise<TakeoutView> =>
			trpcClient.backups.takeout.view.query(),
		refetchInterval: (query) =>
			front ? (query.state.data?.active ? 2_000 : 30_000) : false,
	});
}

/** The parts of the last look, with their names (the panel only). Read again after every look and every import. */
export function useTakeoutParts(enabled: boolean, stamp: number | null) {
	return useQuery({
		queryKey: [...takeoutKey, "parts", stamp],
		enabled,
		queryFn: (): Promise<TakeoutSurvey | null> =>
			trpcClient.backups.takeout.parts.query(),
	});
}

/** The tiles of the last report (the panel only: names and counts of the owner's photos). Read again after every audit. */
export function useTakeoutTiles(enabled: boolean, stamp: number | null) {
	return useQuery({
		queryKey: [...takeoutKey, "report", "tiles", stamp],
		enabled,
		queryFn: (): Promise<TakeoutReportTiles | null> =>
			trpcClient.backups.takeout.report.tiles.query(),
	});
}

/** One list of the report, 50 rows at a time (keyset paging: the next page starts after the last row of this one). */
export function useTakeoutRows(
	category: TakeoutReportCategory,
	filter: TakeoutReportFilter,
	stamp: number,
) {
	return useInfiniteQuery({
		queryKey: [...takeoutKey, "report", "rows", category, filter, stamp],
		initialPageParam: null as TakeoutReportCursor | null,
		queryFn: ({ pageParam }): Promise<TakeoutReportPage> =>
			trpcClient.backups.takeout.report.rows.query({
				category,
				filter,
				after: pageParam,
			}),
		getNextPageParam: (last) => last.next,
	});
}

/** One call on the import: the password is asked for when the server wants it, everything is read again afterwards. */
export const useTakeoutCall = useICloudCall;

export const TAKEOUT_SOURCE_ROOTS: FolderRoots = {
	id: "takeout-source",
	local: "This host (/srv/takeout)",
	label: "Folder with the Takeout files",
	chosen: "Takeout folder",
	empty: "Open or make the folder that holds the Takeout files.",
	list: (input) => trpcClient.backups.takeout.folders.query(input),
	make: (input) => trpcClient.backups.takeout.createFolder.mutate(input),
};

export const TAKEOUT_COPY_ROOTS: FolderRoots = {
	id: "takeout-copy",
	local: "This host (/srv/takeout)",
	label: "Folder for neod's copy",
	chosen: "Folder of the copy",
	empty: "Open or make an empty folder for neod's copy.",
	list: (input) => trpcClient.backups.takeout.folders.query(input),
	make: (input) => trpcClient.backups.takeout.createFolder.mutate(input),
};

/** The photos of a preview, 50 at a time (the panel only: names from the owner's folder). */
export function useTakeoutPlanRows(
	planId: string,
	kind: TakeoutPlanRowKind | undefined,
) {
	return useInfiniteQuery({
		queryKey: [...takeoutKey, "plan", "rows", planId, kind ?? "all"],
		initialPageParam: null as number | null,
		queryFn: ({ pageParam }): Promise<TakeoutPlanPage> =>
			trpcClient.backups.takeout.repair.rows.query({
				planId,
				...(kind ? { kind } : {}),
				after: pageParam,
			}),
		getNextPageParam: (last) => last.next,
	});
}

/** The counts of the exact duplicates, what Immich said, and the stacking runs. Read again when a job starts or ends (`stamp`). */
export function useTakeoutDuplicates(enabled: boolean, stamp: string) {
	return useQuery({
		queryKey: [...takeoutKey, "duplicates", "counts", stamp],
		enabled,
		queryFn: (): Promise<TakeoutDuplicates> =>
			trpcClient.backups.takeout.duplicates.counts.query(),
	});
}

/** The groups of one list, 50 at a time (the panel only: names from the owner's folder); the next page starts after the last group. */
export function useTakeoutDuplicateGroups(
	scope: TakeoutDuplicateScope,
	enabled: boolean,
	stamp: number | null,
) {
	return useInfiniteQuery({
		queryKey: [...takeoutKey, "duplicates", "groups", scope, stamp],
		enabled,
		initialPageParam: null as number | null,
		queryFn: ({ pageParam }): Promise<TakeoutDuplicatePage> =>
			trpcClient.backups.takeout.duplicates.groups.query({
				scope,
				after: pageParam,
			} satisfies TakeoutDuplicateGroupsInput),
		getNextPageParam: (last) => last.next,
	});
}

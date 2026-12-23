import type {
	BackupItemView,
	BackupRunView,
	BackupsSummary,
	BrowseResult,
	ChangesInput,
	ChangesView,
	DownloadLinkInput,
	DownloadLinkView,
	ItemConfig,
	ItemDefaults,
	ItemRunNowInput,
	ItemRunsInput,
	ItemSchedule,
	ItemSetNoteInput,
	RestoreChainView,
	RestorePointView,
	RestoreRequest,
	StorageView,
} from "@neo/shared";
import {
	keepPreviousData,
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval, useRefetchOnFront } from "@/lib/visible-interval";

// The data of the Backups app: the items layer (`backups.items.*`, B1) and what the repository card still reads from the Docker
// backup procedures. Every key starts with "backups", so one invalidation after an action refreshes every screen.

export const BACKUPS_KEY = ["backups"] as const;
export const itemsKey = ["backups", "items", "list"] as const;
export const itemKey = (id: string) =>
	["backups", "items", "item", id] as const;
export const summaryKey = ["backups", "items", "summary"] as const;
export const pointsKey = (id: string) =>
	["backups", "items", "points", id] as const;
export const configKey = (id: string) =>
	["backups", "items", "config", id] as const;
export const storageKey = ["backups", "items", "storage"] as const;
export const defaultsAllKey = ["backups", "items", "defaults"] as const;

const LIST_MS = 30_000;
const RUNNING_MS = 3_000;

/** Every item, with its state and strip. Looked at closely while one runs. */
export function useItems() {
	const front = useRefetchOnFront(itemsKey);
	return useQuery({
		queryKey: itemsKey,
		queryFn: (): Promise<BackupItemView[]> =>
			trpcClient.backups.items.list.query(),
		refetchInterval: (query) =>
			front
				? query.state.data?.some((item) => item.running)
					? RUNNING_MS
					: LIST_MS
				: false,
	});
}

export function useItem(id: string) {
	const front = useRefetchOnFront(itemKey(id));
	return useQuery({
		queryKey: itemKey(id),
		queryFn: (): Promise<BackupItemView> =>
			trpcClient.backups.items.get.query({ id }),
		refetchInterval: (query) =>
			front ? (query.state.data?.running ? RUNNING_MS : LIST_MS) : false,
		retry: false,
	});
}

export function useSummary() {
	return useQuery({
		queryKey: summaryKey,
		queryFn: (): Promise<BackupsSummary> =>
			trpcClient.backups.items.summary.query(),
		refetchInterval: useInFrontInterval(LIST_MS, summaryKey),
	});
}

/** The runs of every item (or one), newest first; `limit` up to 200. */
export function useRuns(
	input: ItemRunsInput,
	options: { running?: boolean } = {},
) {
	const key = ["backups", "items", "runs", input] as const;
	const front = useRefetchOnFront(key);
	return useQuery({
		queryKey: key,
		queryFn: (): Promise<BackupRunView[]> =>
			trpcClient.backups.items.runs.query(input),
		placeholderData: keepPreviousData,
		refetchInterval: front ? (options.running ? RUNNING_MS : LIST_MS) : false,
	});
}

/**
 * The restore points of one item. The server compares the item's runs with the list it just read to say which are pruned, so the
 * item (its newest backup) is asked again once the list is in; the runs of the Backups tab ask again there (a request in flight
 * is not restarted by an invalidation). A list that cannot be read is an error here, and nothing is refreshed on it.
 */
export function usePoints(id: string, enabled = true) {
	const client = useQueryClient();
	return useQuery({
		queryKey: pointsKey(id),
		enabled,
		queryFn: async (): Promise<RestorePointView[]> => {
			const points = await trpcClient.backups.items.points.query({ id });
			void client.invalidateQueries({ queryKey: itemKey(id) });
			void client.invalidateQueries({ queryKey: itemsKey });
			return points;
		},
		gcTime: 0,
	});
}

export function useItemConfig(id: string) {
	return useQuery({
		queryKey: configKey(id),
		queryFn: (): Promise<ItemConfig> =>
			trpcClient.backups.items.config.query({ id }),
	});
}

export function useStorage() {
	return useQuery({
		queryKey: storageKey,
		queryFn: (): Promise<StorageView> =>
			trpcClient.backups.items.storage.query(),
		refetchInterval: useInFrontInterval(LIST_MS, storageKey),
	});
}

export function useDefaultsAll() {
	return useQuery({
		queryKey: defaultsAllKey,
		queryFn: (): Promise<ItemDefaults> =>
			trpcClient.backups.items.defaults.get.query(),
	});
}

/**
 * A restore that is a chain of jobs (a whole stack: the project folder, then each volume): asked until its last part has ended.
 * Not an "in front" interval: the sheet is open, and the chain ends on its own.
 */
export function useRestoreChain(chain: string | null) {
	return useQuery({
		queryKey: ["backups", "items", "restore-chain", chain] as const,
		enabled: chain !== null,
		retry: false,
		gcTime: 0,
		queryFn: (): Promise<RestoreChainView> =>
			trpcClient.backups.items.restoreChain.query({ chain: chain as string }),
		refetchInterval: (query) =>
			query.state.data && query.state.data.state !== "running" ? false : 1_500,
	});
}

/**
 * One folder of one backup. The server answers from an index of the whole snapshot (or, while that is being made, keeps listings for
 * ten minutes), so the page does not ask again for a minute; a backup does not change once made, which is why a refresh of the app
 * does not have to drop it (its key is under "backups" all the same). The list is shown as soon as it arrives, with no other state.
 */
export function useBrowse(
	id: string,
	pointId: string | null,
	path: string,
	enabled = true,
) {
	return useQuery({
		queryKey: ["backups", "items", "browse", id, pointId, path] as const,
		enabled: enabled && pointId !== null,
		retry: false,
		staleTime: 60_000,
		gcTime: 5 * 60_000,
		queryFn: (): Promise<BrowseResult> =>
			trpcClient.backups.items.browse.query({
				id,
				pointId: pointId as string,
				path,
			}),
	});
}

/** What differs for a restore of this backup (the Changes step). Asked once per look: the comparison reads the repository. */
export function useChanges(input: ChangesInput, enabled = true) {
	return useQuery({
		queryKey: ["backups", "items", "changes", input] as const,
		enabled,
		retry: false,
		staleTime: 60_000,
		gcTime: 60_000,
		queryFn: (): Promise<ChangesView> =>
			trpcClient.backups.items.changes.query(input),
	});
}

/** A one-time link for downloading picked files (a zip for a folder or several). */
export function useDownloadLink() {
	const retry = useRetryAfterConfirm();
	return useMutation({
		mutationFn: (input: DownloadLinkInput): Promise<DownloadLinkView> =>
			retry(() => trpcClient.backups.items.downloadLink.mutate(input)),
	});
}

/** One refresh for everything the Backups app shows (and the Machines and Docker summaries, which share the prefix). */
export function refreshBackups(queryClient: QueryClient) {
	return queryClient.invalidateQueries({ queryKey: BACKUPS_KEY });
}

/** The actions on an item. Each refreshes the app when it is done; a confirmation of the owner's password is asked for when needed. */
export function useItemActions() {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const done = () => void refreshBackups(queryClient);
	const runNow = useMutation({
		mutationFn: (input: ItemRunNowInput) =>
			retry(() => trpcClient.backups.items.runNow.mutate(input)),
		onSuccess: done,
	});
	const setNote = useMutation({
		mutationFn: (input: ItemSetNoteInput) =>
			retry(() => trpcClient.backups.items.setNote.mutate(input)),
		onSuccess: done,
	});
	const runAll = useMutation({
		mutationFn: () => retry(() => trpcClient.backups.items.runAll.mutate()),
		onSuccess: done,
	});
	const setEnabled = useMutation({
		mutationFn: (input: { id: string; enabled: boolean }) =>
			retry(() => trpcClient.backups.items.setEnabled.mutate(input)),
		onSuccess: done,
	});
	const setSchedule = useMutation({
		mutationFn: (input: { id: string; schedule: ItemSchedule | null }) =>
			retry(() => trpcClient.backups.items.setSchedule.mutate(input)),
		onSuccess: done,
	});
	const setConfig = useMutation({
		mutationFn: (input: { id: string; config: ItemConfig }) =>
			retry(() => trpcClient.backups.items.setConfig.mutate(input)),
		onSuccess: done,
	});
	const verify = useMutation({
		mutationFn: (input: { id: string; pointId?: string }) =>
			retry(() => trpcClient.backups.items.verify.mutate(input)),
		onSuccess: done,
	});
	const deletePoint = useMutation({
		mutationFn: (input: { id: string; pointId: string; confirm?: string }) =>
			retry(() => trpcClient.backups.items.deletePoint.mutate(input)),
		onSuccess: done,
	});
	const restore = useMutation({
		mutationFn: (input: RestoreRequest) =>
			retry(
				() => trpcClient.backups.items.restore.mutate(input),
				// the server asks for the sign-in before neo's own data is replaced in place (password, second factor, tokens go back)
				input.where === "in-place" && input.itemId === "neo"
					? {
							summary: [
								"Replace neod's own data with this backup, including the password, second factor, passkeys and API tokens",
							],
						}
					: undefined,
			),
		onSuccess: done,
	});
	return {
		runNow,
		runAll,
		setEnabled,
		setSchedule,
		setConfig,
		verify,
		deletePoint,
		setNote,
		restore,
	};
}

/** One change to an item's configuration (design rule 5): the switch shows the new value at once and goes back with a toast on failure. */
export function useConfigChange(id: string) {
	const retry = useRetryAfterConfirm();
	return useOptimisticMutation<unknown, ItemConfig>({
		mutationFn: (config) =>
			retry(() => trpcClient.backups.items.setConfig.mutate({ id, config })),
		updates: [
			{ queryKey: configKey(id), updater: (_current, config) => config },
		],
		invalidate: [BACKUPS_KEY],
		errorTitle: "Could not change what is backed up",
	});
}

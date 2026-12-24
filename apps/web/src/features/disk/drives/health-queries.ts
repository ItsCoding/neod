import type {
	DriveHealthList,
	DriveHealthView,
	DriveKeyInput,
	DriveRatingInput,
} from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

export const DRIVE_HEALTH_KEY = ["disk", "health"] as const;
const VALUES_KEY = ["disk", "health-values"] as const;

/** The server asks a drive every few hours; what is written is counted once a minute. */
const HEALTH_MS = 60_000;

/** The health of every computer's drives. The drive list (`useDrives`) does not wait for it, nor it for the list. */
export function useDriveHealth({ enabled = true }: { enabled?: boolean } = {}) {
	return useQuery({
		queryKey: DRIVE_HEALTH_KEY,
		queryFn: (): Promise<DriveHealthList> =>
			trpcClient.disk.health.list.query(),
		enabled,
		refetchInterval: useInFrontInterval(HEALTH_MS, DRIVE_HEALTH_KEY),
	});
}

/** "All values from the drive", asked for when they are opened. `readAt` in the key: a newer reading is asked for again. */
export function useDriveValues(
	of: DriveKeyInput & { readAt: number | null },
	enabled: boolean,
) {
	return useQuery({
		queryKey: [...VALUES_KEY, of.box, of.key, of.readAt],
		queryFn: () =>
			trpcClient.disk.health.values.query({ box: of.box, key: of.key }),
		enabled,
	});
}

/** Puts the drive the server answered with into the list, so the page shows it at once. */
function useTakeView() {
	const queryClient = useQueryClient();
	return (view: DriveHealthView) =>
		queryClient.setQueryData<DriveHealthList>(DRIVE_HEALTH_KEY, (list) =>
			list
				? {
						...list,
						drives: list.drives.map((d) =>
							d.box === view.box && d.key === view.key ? view : d,
						),
					}
				: list,
		);
}

export function useCheckDrive() {
	const take = useTakeView();
	return useMutation({
		mutationFn: (input: DriveKeyInput) =>
			trpcClient.disk.health.check.mutate(input),
		onSuccess: take,
	});
}

export function useSetRating() {
	const take = useTakeView();
	return useMutation({
		mutationFn: (input: DriveRatingInput) =>
			trpcClient.disk.health.setRating.mutate(input),
		onSuccess: take,
	});
}

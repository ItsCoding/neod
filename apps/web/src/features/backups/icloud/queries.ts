import type { ICloudView } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useRefetchOnFront } from "@/lib/visible-interval";
import { refreshBackups } from "../queries";

export const icloudKey = ["backups", "icloud"] as const;

/** The account and the job that runs now; looked at closely while one does (it may wait for a code). */
export function useICloud(enabled = true) {
	const front = useRefetchOnFront(icloudKey);
	return useQuery({
		queryKey: icloudKey,
		enabled,
		queryFn: (): Promise<ICloudView> => trpcClient.backups.icloud.view.query(),
		refetchInterval: (query) =>
			front ? (query.state.data?.active ? 2_000 : 30_000) : false,
	});
}

/**
 * One call on the iCloud account: the password is asked for when the server wants it (saying what for), everything is read again
 * afterwards, and `problem` is what to show. Closing the password question is not a failure.
 */
export function useICloudCall<T, R = unknown>(
	call: (input: T) => Promise<R>,
	what?: string,
) {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const mutation = useMutation({
		mutationFn: (input: T): Promise<R> =>
			retry(() => call(input), what ? { summary: [what] } : undefined),
		onSettled: () => refreshBackups(queryClient),
	});
	const problem =
		mutation.error && !isConfirmCancelled(mutation.error)
			? errorText(mutation.error)
			: null;
	return { ...mutation, problem };
}

import {
	type QueryClient,
	type QueryKey,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useToast } from "@/components/ui/toast";

/** One cached value the mutation changes at once, before the server has answered. */
export type CacheUpdate<TVariables> = {
	queryKey: QueryKey;
	/** The new value of the cache entry. It only runs when the entry exists (there is nothing to change otherwise). */
	// biome-ignore lint/suspicious/noExplicitAny: the cache entry's type is the caller's, the helper only moves it
	updater: (current: any, variables: TVariables) => any;
};

export type OptimisticMutationOptions<TData, TVariables> = {
	mutationFn: (variables: TVariables) => Promise<TData>;
	/** What the screen shows as soon as the control is used. */
	updates?: CacheUpdate<TVariables>[];
	/** What is read again when the call has ended, whether it worked or not: only the keys it changed. Defaults to the `updates` keys; pass `[]` to read nothing. */
	invalidate?: QueryKey[] | ((variables: TVariables) => QueryKey[]);
	/** The failure toast: what did not happen, naming the object ("Could not stop jellyfin"). The server's reason is its sub line. */
	errorTitle: string | ((variables: TVariables, error: unknown) => string);
	onSuccess?: (data: TData, variables: TVariables) => void;
	/** Set to `false` when the caller shows the failure itself (a confirm dialog that awaits `mutateAsync` shows it inline). Default `true`. */
	toastOnError?: boolean;
};

type Snapshot = { queryKey: QueryKey; data: unknown }[];

/**
 * A mutation that updates the cache first (design rule 5): in-flight reads of the changed keys are cancelled, their values are
 * kept, the updaters run, and when the call fails the values come back and an error toast says why. When the call has ended the
 * `invalidate` keys are read again either way (the `updates` keys when `invalidate` is not given).
 *
 * Two calls in flight on one key are not isolated from each other: a failing call puts back the values it saw, which also wipes
 * the optimistic value of a later call. Guard what can be started twice (`useToggleMutation` does, with `pending`).
 */
export function useOptimisticMutation<TData = unknown, TVariables = void>({
	mutationFn,
	updates = [],
	invalidate,
	errorTitle,
	onSuccess,
	toastOnError = true,
}: OptimisticMutationOptions<TData, TVariables>) {
	const queryClient = useQueryClient();
	const toast = useToast();
	return useMutation<TData, Error, TVariables, Snapshot>({
		mutationFn,
		onMutate: async (variables) => {
			await Promise.all(
				updates.map((u) => queryClient.cancelQueries({ queryKey: u.queryKey })),
			);
			const snapshot: Snapshot = [];
			for (const { queryKey, updater } of updates) {
				// Every cached entry under the key (a list opened with different filters) changes and is restored.
				for (const [key, data] of queryClient.getQueriesData({ queryKey })) {
					if (data === undefined) continue;
					snapshot.push({ queryKey: key, data });
					queryClient.setQueryData(key, updater(data, variables));
				}
			}
			return snapshot;
		},
		onError: (error, variables, snapshot) => {
			for (const { queryKey, data } of snapshot ?? [])
				queryClient.setQueryData(queryKey, data);
			if (toastOnError)
				toast.error(
					typeof errorTitle === "function"
						? errorTitle(variables, error)
						: errorTitle,
					error,
				);
		},
		onSuccess,
		onSettled: (_data, _error, variables) =>
			invalidateAll(
				queryClient,
				typeof invalidate === "function"
					? invalidate(variables)
					: (invalidate ?? updates.map((u) => u.queryKey)),
			),
	});
}

const invalidateAll = (queryClient: QueryClient, keys: QueryKey[]) =>
	Promise.all(
		keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
	);

/**
 * A switch bound to server state (design rule 5): `mutate(next)` shows `next` at once, the switch is `pending` (and should be
 * disabled) until the call ends, and a failure puts the old value back with an error toast. A second change while one is running is
 * ignored, so a double click cannot send two.
 */
export function useToggleMutation<TData = unknown>({
	mutationFn,
	queryKey,
	apply,
	invalidate,
	errorTitle,
	onSuccess,
}: {
	mutationFn: (next: boolean) => Promise<TData>;
	/** The cached value the switch reads. */
	queryKey: QueryKey;
	/** The cached value with the switch set to `next`. */
	// biome-ignore lint/suspicious/noExplicitAny: the cache entry's type is the caller's
	apply: (current: any, next: boolean) => any;
	invalidate?: QueryKey[];
	errorTitle: string | ((next: boolean, error: unknown) => string);
	onSuccess?: (data: TData, next: boolean) => void;
}) {
	const mutation = useOptimisticMutation<TData, boolean>({
		mutationFn,
		updates: [{ queryKey, updater: apply }],
		invalidate: invalidate ?? [queryKey],
		errorTitle,
		onSuccess,
	});
	return {
		/** The value the switch shows while the call runs; undefined when idle (show the cached value). */
		pendingValue: mutation.isPending ? mutation.variables : undefined,
		pending: mutation.isPending,
		toggle: (next: boolean) => {
			if (!mutation.isPending) mutation.mutate(next);
		},
	};
}

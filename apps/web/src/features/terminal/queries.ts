import {
	DEFAULT_TERMINAL_SETTINGS,
	type TerminalSession,
	type TerminalSettings,
	type TerminalSettingsPatch,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { neoCode } from "@/lib/errors";
import { useOptimisticMutation } from "@/lib/mutations";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";

export const sessionsKey = ["terminal", "sessions"] as const;
export const targetsKey = ["terminal", "targets"] as const;
export const settingsKey = ["terminal", "settings"] as const;

/** `terminal.sessions.list`, kept current by the `watch` subscription (it yields the full list on every change). */
export function useSessionList() {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: sessionsKey,
		queryFn: () => trpcClient.terminal.sessions.list.query(),
	});
	// The list lives in the query cache; the shared subscription only keeps it current (once, for every window).
	useSharedSubscription<null>(
		"terminal.sessions.watch",
		() => {
			const subscription = trpcClient.terminal.sessions.watch.subscribe(
				undefined,
				{
					onData: (list: TerminalSession[]) =>
						queryClient.setQueryData(sessionsKey, list),
					onError: (error: unknown) => {
						if (neoCode(error) === "UNAUTHENTICATED") {
							void queryClient.invalidateQueries({ queryKey: meQueryKey });
						}
					},
				},
			);
			return () => subscription.unsubscribe();
		},
		null,
	);
	return query;
}

/** The terminal settings (`terminal.settings`); `update` shows the change at once and saves it. */
export function useTerminalSettings() {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: settingsKey,
		queryFn: () => trpcClient.terminal.settings.get.query(),
	});
	// The change shows at once; when the server refuses it the old value comes back and an error toast says so (P-14).
	const mutation = useOptimisticMutation<
		TerminalSettings,
		TerminalSettingsPatch
	>({
		mutationFn: (patch) => trpcClient.terminal.settings.set.mutate(patch),
		updates: [
			{
				queryKey: settingsKey,
				updater: (current: TerminalSettings | undefined, patch) => ({
					...(current ?? DEFAULT_TERMINAL_SETTINGS),
					...patch,
				}),
			},
		],
		// the server returns the saved settings, which replace the optimistic value; nothing is read again
		invalidate: [],
		errorTitle: "Could not save the terminal setting",
		onSuccess: (saved) => queryClient.setQueryData(settingsKey, saved),
	});
	const { mutate } = mutation;
	const update = useCallback(
		(patch: TerminalSettingsPatch) => {
			// A change before the settings have arrived starts from the defaults, as the screen shows them.
			if (queryClient.getQueryData(settingsKey) === undefined)
				queryClient.setQueryData(settingsKey, DEFAULT_TERMINAL_SETTINGS);
			mutate(patch);
		},
		[mutate, queryClient],
	);
	return { settings: query.data ?? DEFAULT_TERMINAL_SETTINGS, update };
}

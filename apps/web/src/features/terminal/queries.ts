import {
	DEFAULT_TERMINAL_SETTINGS,
	type TerminalSession,
	type TerminalSettings,
	type TerminalSettingsPatch,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { useToast } from "@/components/ui/toast";
import { errorText, neoCode } from "@/lib/errors";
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
		(_set, refused) => {
			const subscription = trpcClient.terminal.sessions.watch.subscribe(
				undefined,
				{
					onData: (list: TerminalSession[]) =>
						queryClient.setQueryData(sessionsKey, list),
					onError: (error: unknown) => {
						if (neoCode(error) === "FORBIDDEN") refused();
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

/**
 * Renames or removes one quick start by its id. The server changes that one in the list it holds: a page that read the
 * list before another device added to it must not write its own copy back.
 */
export function useQuickStartChanges() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const change = (call: Promise<TerminalSettings>) =>
		call.then(
			(saved) => queryClient.setQueryData(settingsKey, saved),
			(error: unknown) => {
				toast(errorText(error, "The request failed."), {
					kind: "error",
					sub: "The quick start was not changed.",
				});
				// it may be gone: read what there is
				void queryClient.invalidateQueries({ queryKey: settingsKey });
			},
		);
	return {
		rename: (id: string, name: string) =>
			void change(
				trpcClient.terminal.settings.quickStarts.rename.mutate({ id, name }),
			),
		remove: (id: string) =>
			void change(
				trpcClient.terminal.settings.quickStarts.remove.mutate({ id }),
			),
	};
}

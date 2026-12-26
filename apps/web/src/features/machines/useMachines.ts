import type { Machine, MachinesEvent, PowerAction } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { mergeIntoDetails } from "@/features/machines/detail/queries";
import { powerVerb } from "@/features/machines/format";
import {
	applyMachinesEvent,
	capacityChanged,
	fetchMachines,
	machinesKey,
	refreshCapacity,
} from "@/features/machines/queries";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";

export type MachinesStatus = "loading" | "live" | "reconnecting";
type Link = "connecting" | "live" | "reconnecting";

/**
 * `machines.watch` keeps the list cache and every loaded machine detail current. Every subscription starts with a
 * full snapshot, so a reconnect replaces the cache instead of patching a stale one. The detail page uses it too, so a
 * machine opened by its link follows its power state. One subscription serves every page and window that calls it
 * (`useSharedSubscription`). `wanted` false: nothing is subscribed (a place that does not offer machines).
 */
export function useWatchMachines(wanted = true): Link {
	const queryClient = useQueryClient();
	return useSharedSubscription<Link>(
		wanted ? "machines.watch" : null,
		(set, refused) => {
			const subscription = trpcClient.machines.watch.subscribe(undefined, {
				onData: (event: MachinesEvent) => {
					// Read before the event is applied: a machine that appears, goes or gets other hardware moves the host's capacity.
					const moved = capacityChanged(
						queryClient.getQueryData<Machine[]>(machinesKey),
						event,
					);
					queryClient.setQueryData<Machine[]>(machinesKey, (list) =>
						applyMachinesEvent(list, event),
					);
					if (moved) void refreshCapacity(queryClient);
					mergeIntoDetails(queryClient, event);
					set("live");
				},
				onError: (error: unknown) => {
					set("reconnecting");
					if (neoCode(error) === "FORBIDDEN") refused();
					if (neoCode(error) === "UNAUTHENTICATED") {
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
					}
				},
			});
			return () => subscription.unsubscribe();
		},
		"connecting",
	);
}

/** The machine list: `machines.list` for the first paint, then `machines.watch` (see `useWatchMachines`). */
export function useMachines(): {
	machines: Machine[];
	status: MachinesStatus;
	/** The error of `machines.list` when it failed (the list is then empty, and that is not "no machines"). */
	error: Error | null;
	retry: () => void;
} {
	const queryClient = useQueryClient();
	const link = useWatchMachines();
	const query = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		meta: { persist: true },
	});

	// "loading" until the first list has arrived; then "live", or "reconnecting" while the watch subscription is down
	// or the list could not be loaded at all.
	const status: MachinesStatus =
		link === "reconnecting" || query.isError
			? "reconnecting"
			: query.isPending
				? "loading"
				: "live";
	return {
		machines: query.data ?? [],
		status,
		error: query.error,
		retry: () => void queryClient.invalidateQueries({ queryKey: machinesKey }),
	};
}

/** Retry delays for a power call that never reached the server (no `neoCode` in the answer). */
const RETRY_MS = [1000, 2000, 5000];

/**
 * `machines.power`. Each call gets a fresh `opId`; retries of the same call reuse it, so the server applies it once.
 * A failure is an error toast that names the machine and the action ("Could not shut down dev-01") with the server's
 * reason; with `{ inline: true }` it is thrown instead, for a confirm dialog that shows it in itself.
 */
export function usePower() {
	const toast = useToast();
	return useCallback(
		async (
			name: string,
			action: PowerAction,
			options: { inline?: boolean } = {},
		) => {
			const opId = crypto.randomUUID();
			for (let attempt = 0; ; attempt += 1) {
				try {
					await trpcClient.machines.power.mutate({ name, action, opId });
					return;
				} catch (error) {
					const delay = RETRY_MS[attempt];
					if (neoCode(error) !== undefined || delay === undefined) {
						if (options.inline) throw error;
						toast.error(
							`Could not ${powerVerb[action].toLowerCase()} ${name}`,
							error,
						);
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, delay));
				}
			}
		},
		[toast],
	);
}

/** The current time, refreshed every `intervalMs` (uptimes and "last ran" text). */
export function useNow(intervalMs = 30_000) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [intervalMs]);
	return now;
}

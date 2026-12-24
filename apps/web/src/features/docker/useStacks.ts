import type {
	BoxView,
	Stack,
	StackDetail,
	StackName,
	StacksEvent,
} from "@neo/shared";
import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import {
	composeKey,
	containersKey,
	deploymentsKey,
	envKey,
	revisionsKey,
	stackDetailKey,
	stacksKey,
} from "@/features/docker/queries";
import { publishingKey } from "@/features/docker/tunnel";
import { jobDidNotSucceed, waitForJob } from "@/features/docker/wait-for-job";
import { boxesKey } from "@/features/settings/boxes/queries";
import { errorText, neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";

export type StacksStatus = "loading" | "live" | "reconnecting";
type Link = "connecting" | "live" | "reconnecting";

/** Applies one `stacks.watch` event to the cached list. A snapshot replaces everything, so a reconnect cannot leave stale rows. */
export function applyStacksEvent(
	list: Stack[] | undefined,
	event: StacksEvent,
): Stack[] {
	const current = list ?? [];
	switch (event.kind) {
		case "snapshot":
			return event.stacks;
		case "upsert": {
			const { stack } = event;
			return current.some((s) => s.name === stack.name)
				? current.map((s) => (s.name === stack.name ? stack : s))
				: [...current, stack];
		}
		case "remove":
			return current.filter((s) => s.name !== event.name);
	}
}

/**
 * The list fields of a stack, merged into an open detail so it follows the stack without a refetch. When it is on another
 * computer, or its box went away or came back, the rest of the detail (services, containers, revisions) says nothing
 * about it any more: it is read again. A name that is another stack's now keeps nothing at all, so that no form of the
 * old one is filled or saved on the new one.
 */
function mergeDetail(queryClient: QueryClient, stack: Stack) {
	const key = stackDetailKey(stack.name);
	const detail = queryClient.getQueryData<StackDetail>(key);
	if (!detail) return;
	const stale = [
		key,
		revisionsKey(stack.name),
		deploymentsKey(stack.name),
		publishingKey(stack.name),
	];
	if (detail.id !== stack.id) {
		for (const queryKey of [
			...stale,
			envKey(stack.name),
			composeKey(stack.name),
		])
			void queryClient.resetQueries({ queryKey });
		return;
	}
	// these fields are absent when they do not apply: a spread alone would keep what the last answer said
	const { box, notBackedUp, offlineSince, directPending, sleep, ...rest } =
		detail;
	queryClient.setQueryData<StackDetail>(key, { ...rest, ...stack });
	const moved =
		box !== stack.box ||
		(offlineSince === undefined) !== (stack.offlineSince === undefined);
	if (!moved) return;
	for (const queryKey of stale)
		void queryClient.invalidateQueries({ queryKey });
}

/**
 * `stacks.watch` keeps the list cache and every loaded stack detail current. Every subscription starts with a full
 * snapshot, so a reconnect replaces the cache. The list page and the detail page both call it (phase 2 lesson M3:
 * a page that does not subscribe never shows what happens to its stack). One subscription serves every page and
 * window that calls it (`useSharedSubscription`).
 */
export function useWatchStacks(): Link {
	const queryClient = useQueryClient();
	return useSharedSubscription<Link>(
		"stacks.watch",
		(set) => {
			const subscription = trpcClient.stacks.watch.subscribe(undefined, {
				onData: (event: StacksEvent) => {
					queryClient.setQueryData<Stack[]>(stacksKey, (list) =>
						applyStacksEvent(list, event),
					);
					if (event.kind === "upsert") mergeDetail(queryClient, event.stack);
					// marked old only: reading it now would take the page away under a delete dialog that is finishing
					if (event.kind === "remove")
						void queryClient.invalidateQueries({
							queryKey: stackDetailKey(event.name),
							refetchType: "none",
						});
					if (event.kind === "snapshot") {
						for (const stack of event.stacks) mergeDetail(queryClient, stack);
					}
					set("live");
				},
				onError: (error: unknown) => {
					set("reconnecting");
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

/** The stacks list: `stacks.list` for the first paint, then `stacks.watch`. */
export function useStacks(): {
	stacks: Stack[];
	status: StacksStatus;
	error: Error | null;
	retry: () => void;
} {
	const queryClient = useQueryClient();
	const link = useWatchStacks();
	const query = useQuery({
		queryKey: stacksKey,
		queryFn: () => trpcClient.stacks.list.query(),
		meta: { persist: true },
	});
	const status: StacksStatus =
		link === "reconnecting" || query.isError
			? "reconnecting"
			: query.isPending
				? "loading"
				: "live";
	return {
		stacks: query.data ?? [],
		status,
		error: query.error,
		retry: () => void queryClient.invalidateQueries({ queryKey: stacksKey }),
	};
}

/** `stacks.get`; the live list fields come from `stacks.watch` through `mergeDetail`. */
export function useStackDetail(name: string) {
	return useQuery({
		queryKey: stackDetailKey(name),
		queryFn: (): Promise<StackDetail> => trpcClient.stacks.get.query({ name }),
		enabled: name !== "",
		retry: false,
	});
}

/**
 * The list row of a stack, if the list was loaded (design rule 4: a detail opened from a list starts from what the list knows).
 * Not a `placeholderData` of `useStackDetail`: the detail has fields the row lacks, and every tab reads them.
 */
export function useStackSeed(name: string): Stack | undefined {
	const queryClient = useQueryClient();
	return queryClient
		.getQueryData<Stack[]>(stacksKey)
		?.find((s) => s.name === name);
}

export const messageOf = (error: unknown, fallback = "That did not work.") =>
	errorText(error, fallback);

export type StackActionName = "up" | "down" | "restart" | "stop" | "start";

/** What each action is called in a toast: "Could not stop jellyfin" / "jellyfin stopped". */
const ACTION_WORDS: Record<StackActionName, { verb: string; done: string }> = {
	up: { verb: "start", done: "started" },
	start: { verb: "start", done: "started" },
	down: { verb: "stop", done: "stopped" },
	stop: { verb: "stop", done: "stopped" },
	restart: { verb: "restart", done: "restarted" },
};

/** The stack shows as busy at once (design rule 5): in the list and in the open detail. Returns the way back. */
function markBusy(queryClient: QueryClient, name: string, op: StackActionName) {
	const busy = { op, jobId: null, since: Date.now() } as const;
	const list = queryClient.getQueryData<Stack[]>(stacksKey);
	const detail = queryClient.getQueryData<StackDetail>(stackDetailKey(name));
	if (list)
		queryClient.setQueryData<Stack[]>(
			stacksKey,
			list.map((s) => (s.name === name ? { ...s, busy } : s)),
		);
	if (detail)
		queryClient.setQueryData<StackDetail>(stackDetailKey(name), {
			...detail,
			busy,
		});
	return () => {
		if (list) queryClient.setQueryData(stacksKey, list);
		if (detail) queryClient.setQueryData(stackDetailKey(name), detail);
	};
}

/** The id of the stack that is on screen under this name: of its page where one is open, else from the list. */
function stackIdOf(queryClient: QueryClient, name: string) {
	const page = queryClient
		.getQueryCache()
		.find<StackDetail>({ queryKey: stackDetailKey(name) });
	const listed = queryClient
		.getQueryData<Stack[]>(stacksKey)
		?.find((s) => s.name === name);
	const shown = page?.getObserversCount() ? page.state.data : undefined;
	return (shown ?? listed ?? page?.state.data)?.id;
}

/** Whether a CONFLICT of `stacks.create` is about the name: "box-2 is offline." is one too, and is not. */
export const isNameConflict = (message: string) =>
	/name|already exists/i.test(message);

/**
 * The id a dialog sends with what it does: of the stack that had this name when it was opened. The server refuses when the
 * name is another stack's by then.
 */
export function useShownStackId(name: string, open: boolean) {
	const queryClient = useQueryClient();
	const shown = useRef<string>(undefined);
	if (!open) shown.current = undefined;
	else shown.current ??= stackIdOf(queryClient, name);
	return () => (shown.current ? { id: shown.current } : {});
}

/**
 * The ids of the stacks as first read while `open`, for a screen that names stacks without showing their page. `of` says
 * what the screen is about: another one reads them anew. `reading` until the list has answered.
 */
export function useStackIdsAtOpen(of: string, open = true) {
	const list = useQuery({
		queryKey: stacksKey,
		queryFn: () => trpcClient.stacks.list.query(),
		enabled: open,
	});
	const held = useRef<{ of: string; ids: ReadonlyMap<string, string> }>(
		undefined,
	);
	if (open && list.isFetchedAfterMount && list.data && held.current?.of !== of)
		held.current = { of, ids: new Map(list.data.map((s) => [s.name, s.id])) };
	const ids = held.current?.of === of ? held.current.ids : undefined;
	return {
		idOf: (name: string): { id?: string } => {
			const id = ids?.get(name);
			return id ? { id } : {};
		},
		reading: open && !list.isFetchedAfterMount,
	};
}

/** A stack's name as a toast says it: with its box, from the lists already read, when it is not on this server. */
export function stackLabel(queryClient: QueryClient, name: string): string {
	const box = (
		queryClient
			.getQueryData<Stack[]>(stacksKey)
			?.find((s) => s.name === name) ??
		queryClient.getQueryData<StackDetail>(stackDetailKey(name))
	)?.box;
	if (!box) return name;
	const known = queryClient
		.getQueryData<BoxView[]>(boxesKey)
		?.find((b) => b.id === box);
	return `${name} on ${known?.name ?? "another computer"}`;
}

/**
 * `stacks.action` (design rules 3, 5, 6): the stack is busy at once, the job is followed to its end, and the end is a toast that
 * names the stack ("jellyfin stopped" / "Could not stop jellyfin" with the reason). A second call on a busy stack is ignored.
 * Each call gets a fresh `opId`. Resolves with the call's answer, or null when it failed.
 */
export function useStackAction() {
	const toast = useToast();
	const queryClient = useQueryClient();
	return useCallback(
		async (name: StackName, action: StackActionName, service?: string) => {
			const words = ACTION_WORDS[action];
			const label = stackLabel(queryClient, name);
			const what = service ? `${service} of ${label}` : label;
			const current = queryClient
				.getQueryData<Stack[]>(stacksKey)
				?.find((s) => s.name === name);
			if (current?.busy) return null;
			const id = stackIdOf(queryClient, name);
			const undo = markBusy(queryClient, name, action);
			try {
				const result = await trpcClient.stacks.action.mutate({
					name,
					...(id ? { id } : {}),
					action,
					opId: crypto.randomUUID(),
					...(service ? { service } : {}),
				});
				const jobId = (result as { jobId?: string } | undefined)?.jobId;
				const job = jobId ? await waitForJob(jobId) : null;
				void queryClient.invalidateQueries({ queryKey: stacksKey });
				void queryClient.invalidateQueries({
					queryKey: stackDetailKey(name),
				});
				void queryClient.invalidateQueries({ queryKey: containersKey });
				if (jobId && !job)
					// The link to the job broke: its end is not known, so no success is claimed.
					toast(`${what}: ${words.verb} was sent`, {
						kind: "info",
						sub: "The link to it broke, so the result is not known.",
					});
				else if (job && jobDidNotSucceed(job))
					toast.error(
						`Could not ${words.verb} ${what}`,
						new Error(job.message || "The job stopped early."),
					);
				else toast(`${what} ${words.done}`, { kind: "success" });
				return result;
			} catch (error) {
				undo();
				// what was put back may be out of date, when the server refused because the stack is another one by now
				if (neoCode(error) === "CONFLICT") {
					void queryClient.invalidateQueries({ queryKey: stacksKey });
					void queryClient.invalidateQueries({
						queryKey: stackDetailKey(name),
					});
				}
				toast.error(`Could not ${words.verb} ${what}`, error);
				return null;
			}
		},
		[toast, queryClient],
	);
}

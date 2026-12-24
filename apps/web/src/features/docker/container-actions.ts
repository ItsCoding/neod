import type { Container } from "@neo/shared";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { type ToastFn, useToast } from "@/components/ui/toast";
import { keyOf, onBox, onItsBox } from "@/features/docker/boxes";
import {
	containersKey,
	refreshVolumes,
	stackDetailKey,
} from "@/features/docker/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";

export type ContainerOp = "restart" | "stop" | "start" | "remove";

/** What a row reads while its container is being worked on ("Restarting…"). */
export const CONTAINER_PENDING_TEXT: Record<ContainerOp, string> = {
	restart: "Restarting…",
	stop: "Stopping…",
	start: "Starting…",
	remove: "Removing…",
};
const VERB: Record<ContainerOp, string> = {
	restart: "restart",
	stop: "stop",
	start: "start",
	remove: "remove",
};
const DONE: Record<ContainerOp, string> = {
	restart: "restarted",
	stop: "stopped",
	start: "started",
	remove: "removed",
};

/** Containers a call is running for, shared by every view of them (the list, a stack's table, the container page). */
let pending: ReadonlyMap<string, ContainerOp> = new Map();
const listeners = new Set<() => void>();
const setPending = (id: string, op: ContainerOp | null) => {
	const next = new Map(pending);
	if (op) next.set(id, op);
	else next.delete(id);
	pending = next;
	for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

/** The containers (by `keyOf`: the id, and the box of one elsewhere) that have a call in flight, with the operation. */
export function usePendingContainers(): ReadonlyMap<string, ContainerOp> {
	return useSyncExternalStore(
		subscribe,
		() => pending,
		() => pending,
	);
}

/** The state a container shows as soon as the call is sent (design rule 5); restart keeps its state, the row's badge says it. */
const OPTIMISTIC_STATE: Partial<Record<ContainerOp, Container["state"]>> = {
	stop: "exited",
	start: "running",
};

async function patchContainer(
	queryClient: QueryClient,
	key: string,
	op: ContainerOp,
): Promise<() => void> {
	// A read that is already on its way would paint the old state over the patch when it lands.
	await queryClient.cancelQueries({ queryKey: containersKey });
	const state = OPTIMISTIC_STATE[op];
	const undo: (() => void)[] = [];
	// every cached list: this server's, and the one of every box
	for (const [queryKey, list] of queryClient.getQueriesData<Container[]>({
		queryKey: containersKey,
	})) {
		const before = list?.find((c) => keyOf(c) === key);
		if (!list || !before) continue;
		queryClient.setQueryData<Container[]>(
			queryKey,
			op === "remove"
				? list.filter((c) => keyOf(c) !== key)
				: state
					? list.map((c) => (keyOf(c) === key ? { ...c, state } : c))
					: list,
		);
		undo.push(() =>
			queryClient.setQueryData<Container[]>(queryKey, (current) => {
				if (!current) return current;
				return current.some((c) => keyOf(c) === key)
					? current.map((c) => (keyOf(c) === key ? before : c))
					: [...current, before];
			}),
		);
	}
	return () => {
		for (const back of undo) back();
	};
}

export type ContainerRunResult = {
	done: Container[];
	failed: { container: Container; error: unknown }[];
};

/** `run` takes at most this many calls at once: a bulk restart of 40 containers must not open 40 requests. */
export const CONTAINER_CONCURRENCY = 3;

async function runAll(
	list: Container[],
	one: (c: Container) => Promise<void>,
	onProgress?: (finished: number, total: number) => void,
): Promise<ContainerRunResult> {
	const result: ContainerRunResult = { done: [], failed: [] };
	let next = 0;
	let finished = 0;
	const worker = async () => {
		while (next < list.length) {
			const container = list[next++] as Container;
			const [settled] = await Promise.allSettled([one(container)]);
			if (settled.status === "fulfilled") result.done.push(container);
			else result.failed.push({ container, error: settled.reason });
			finished += 1;
			onProgress?.(finished, list.length);
		}
	};
	await Promise.all(
		Array.from(
			{ length: Math.min(CONTAINER_CONCURRENCY, list.length) },
			worker,
		),
	);
	return result;
}

function announce(
	toast: ToastFn,
	op: ContainerOp,
	total: number,
	{ done, failed }: ContainerRunResult,
	named: (c: Container) => string,
) {
	if (total === 1) {
		const one = done[0] ?? failed[0]?.container;
		const name = one ? named(one) : "container";
		if (failed[0])
			toast.error(`Could not ${VERB[op]} ${name}`, failed[0].error);
		else toast(`${name} ${DONE[op]}`, { kind: "success" });
		return;
	}
	if (failed.length === 0) {
		toast(`${done.length} containers ${DONE[op]}`, { kind: "success" });
		return;
	}
	const first = failed[0] as ContainerRunResult["failed"][number];
	toast.error(
		`${failed.length} of ${total} containers could not be ${DONE[op]}`,
		new Error(
			`${named(first.container)}: ${first.error instanceof Error ? first.error.message : "that did not work"}`,
		),
	);
}

/**
 * Container start, stop, restart and remove (design rules 3, 5, 6). Each container is marked pending at once (a badge on its row,
 * its menu disabled, a second click ignored), changes in the cache before the answer for stop, start and remove, and is put back
 * with the reason when the call fails. A bulk run does three at a time with `Promise.allSettled`, reports "n of m" through
 * `onProgress`, and ends in one toast that names what happened.
 */
export function useContainerActions() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const pendingNow = usePendingContainers();
	// with a second box a result says where the container is
	const boxes = useMachineBoxes();
	const run = useCallback(
		async (
			list: Container[],
			op: ContainerOp,
			options: {
				onProgress?: (finished: number, total: number) => void;
				/** A stack whose detail shows these containers: read again when the run ends. */
				stack?: string;
				silent?: boolean;
			} = {},
		): Promise<ContainerRunResult> => {
			const todo = list.filter((c) => !pending.has(keyOf(c)));
			for (const c of todo) setPending(keyOf(c), op);
			const result = await runAll(
				todo,
				async (c) => {
					const undo = await patchContainer(queryClient, keyOf(c), op);
					try {
						await trpcClient.docker.containers.action.mutate({
							id: c.id,
							action: op,
							...onItsBox(c),
						});
					} catch (error) {
						undo();
						throw error;
					} finally {
						setPending(keyOf(c), null);
					}
				},
				options.onProgress,
			);
			void queryClient.invalidateQueries({ queryKey: containersKey });
			refreshVolumes(queryClient);
			const stacks = new Set(
				todo.map((c) => c.stack).filter((s): s is string => Boolean(s)),
			);
			if (options.stack) stacks.add(options.stack);
			for (const stack of stacks)
				void queryClient.invalidateQueries({ queryKey: stackDetailKey(stack) });
			if (!options.silent && todo.length > 0)
				announce(toast, op, todo.length, result, (c) =>
					onBox(c.name, c, boxes),
				);
			return result;
		},
		[queryClient, toast, boxes],
	);
	return { run, pending: pendingNow };
}

import type { JobView } from "@neo/shared";
import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { neoCode } from "@/lib/errors";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";

/** The states after which a job changes no more. */
export const isJobFinal = (job: JobView | null): boolean =>
	job !== null &&
	(job.state === "succeeded" ||
		job.state === "failed" ||
		job.state === "cancelled" ||
		job.state === "interrupted");

export interface WatchedJob {
	/** The latest view of the job (null until the first one arrives). */
	job: JobView | null;
	/** Set when the link to the job broke; the job may still finish. Cleared by the next view. */
	linkError: string | null;
	/** neod has no such job (any more): there is nothing to wait for. */
	missing?: boolean;
}

const NOTHING: WatchedJob = { job: null, linkError: null };

export interface WatchJobOptions {
	/** Query keys to invalidate when the job is final (it succeeded or not: what it changed may be there either way). */
	invalidate?: readonly QueryKey[];
	/** Called once the job is final, with its last view (a stopped or failed job included). */
	onDone?: (job: JobView) => void;
}

/**
 * The live view of one job (`jobs.watch`), the way every screen that starts a job should follow it: one subscription per job
 * however many components watch it (the shared subscription), and when the job is final the queries that show what it changed
 * are fetched again, so the result is on the screen without a reload or a visit to another page.
 *
 * `jobId` null or undefined watches nothing. A job that is already final when the component mounts counts as done too.
 * `invalidate` and `onDone` are read when the job ends, so they may change between renders. Every component that watches the
 * same job runs its own `onDone` (the subscription is shared, the callbacks are not): a toast in `onDone` shows once per
 * mounted watcher, so show one from one place only.
 */
export function useWatchJob(
	jobId: string | null | undefined,
	options: WatchJobOptions = {},
): WatchedJob & { done: boolean } {
	const queryClient = useQueryClient();
	const watched = useSharedSubscription<WatchedJob>(
		jobId ? `job:${jobId}` : null,
		(set, refused) => {
			if (!jobId) return () => {};
			const subscription = trpcClient.jobs.watch.subscribe(
				{ id: jobId },
				{
					onData: (view: JobView) => set({ job: view, linkError: null }),
					onError: (error: unknown) => {
						if (neoCode(error) === "FORBIDDEN") refused();
						set((previous) => ({
							job: previous.job,
							...(neoCode(error) === "NOT_FOUND" && { missing: true }),
							linkError:
								error instanceof Error && error.message
									? error.message
									: "Lost the connection to the job. It may still finish.",
						}));
					},
				},
			);
			return () => subscription.unsubscribe();
		},
		NOTHING,
	);
	const done = isJobFinal(watched.job);
	const latest = useRef(options);
	latest.current = options;
	// A job sends no more views once it is final, but a hidden tab closes the subscription and the next one delivers the
	// final view again, as a new object: the end of a job is handled once per job id.
	const finalJob = done ? watched.job : null;
	const handled = useRef<string | null>(null);
	useEffect(() => {
		if (finalJob === null || handled.current === finalJob.id) return;
		handled.current = finalJob.id;
		for (const queryKey of latest.current.invalidate ?? [])
			void queryClient.invalidateQueries({ queryKey });
		latest.current.onDone?.(finalJob);
	}, [finalJob, queryClient]);
	return { ...watched, done };
}

/**
 * For a screen that knows only that something is busy (a status line that says "running") and shows what it produced in
 * other queries: when `busy` goes from true to false, `keys` are fetched again at once. Without it those queries wait for
 * their next slow poll and the result is not there until a reload or a visit to another page.
 */
export function useRefreshWhenDone(busy: boolean, keys: readonly QueryKey[]) {
	const queryClient = useQueryClient();
	const was = useRef(busy);
	const latest = useRef(keys);
	latest.current = keys;
	useEffect(() => {
		if (was.current && !busy)
			for (const queryKey of latest.current)
				void queryClient.invalidateQueries({ queryKey });
		was.current = busy;
	}, [busy, queryClient]);
}

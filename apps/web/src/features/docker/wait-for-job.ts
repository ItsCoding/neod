import type { JobView } from "@neo/shared";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal } from "@/lib/use-watch-job";

/**
 * Follows one job to its end without a component (a menu action, a bulk run): resolves with the last view once the job is
 * final, or with null when the link to the job broke (the job may still finish). Design rule 6: an action that starts a job
 * is not "done" when the call returns.
 */
export function waitForJob(jobId: string): Promise<JobView | null> {
	return new Promise((resolve) => {
		let subscription: { unsubscribe(): void } | undefined;
		let settled = false;
		const finish = (view: JobView | null) => {
			if (settled) return;
			settled = true;
			// Unsubscribing from inside the subscription's own callback is not safe on every transport.
			queueMicrotask(() => subscription?.unsubscribe());
			resolve(view);
		};
		subscription = trpcClient.jobs.watch.subscribe(
			{ id: jobId },
			{
				onData: (view: JobView) => {
					if (isJobFinal(view)) finish(view);
				},
				onError: () => finish(null),
			},
		);
		if (settled) subscription.unsubscribe();
	});
}

/** A job that ended without succeeding (failed, stopped, cancelled, interrupted). */
export const jobDidNotSucceed = (job: JobView | null) =>
	job !== null && job.state !== "succeeded";

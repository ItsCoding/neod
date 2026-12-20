import type { JobView } from "@neo/shared";
import type { JobService } from "./service.js";
import { isFinal } from "./store.js";

export type WaitResult = "succeeded" | "failed" | "cancelled" | "timeout";

/**
 * Resolves when the job is final, the time is up, or the signal is aborted. `failed` covers an interrupted job. The
 * watch is always removed again.
 */
export function waitForJob(
	jobs: Pick<JobService, "watch">,
	id: string,
	opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<WaitResult> {
	return new Promise<WaitResult>((resolve) => {
		let unwatch: (() => void) | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		const finish = (result: WaitResult) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			// `watch` calls the listener before it returns the way to stop: stop after that.
			queueMicrotask(() => unwatch?.());
			resolve(result);
		};
		const onAbort = () => finish("cancelled");
		if (opts.signal?.aborted) {
			resolve("cancelled");
			return;
		}
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		timer = setTimeout(() => finish("timeout"), opts.timeoutMs);
		timer.unref?.();
		const listener = (view: JobView) => {
			if (!isFinal(view.state)) return;
			finish(
				view.state === "succeeded"
					? "succeeded"
					: view.state === "cancelled"
						? "cancelled"
						: "failed",
			);
		};
		try {
			unwatch = jobs.watch(id, listener);
		} catch {
			finish("failed");
			return;
		}
	});
}

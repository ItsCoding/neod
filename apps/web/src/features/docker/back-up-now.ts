import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { useToast } from "@/components/ui/toast";
import { volumesKey } from "@/features/docker/queries";
import { jobDidNotSucceed, waitForJob } from "@/features/docker/wait-for-job";
import { refreshDockerBackups } from "@/features/settings/backups/dockerQueries";
import { trpcClient } from "@/lib/trpc";

/** The stacks a backup is running for, shared by every place that offers "Back up now" (volumes, a stack's storage, Backups). */
let running: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const mark = (stack: string, on: boolean) => {
	const next = new Set(running);
	if (on) next.add(stack);
	else next.delete(stack);
	running = next;
	for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

/**
 * "Back up now" that follows its job (design rule 6, P-32): the button of that stack stays in `loading` ("Backing up…") until the
 * backup has ended, the end is a toast that names the stack, and the volume and backup lists are read again.
 */
export function useBackUpNow() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const active = useSyncExternalStore(
		subscribe,
		() => running,
		() => running,
	);
	const start = useCallback(
		async (stack: string) => {
			if (running.has(stack)) return;
			mark(stack, true);
			try {
				const { jobId } = await trpcClient.backups.docker.runNow.mutate({
					stack,
					opId: crypto.randomUUID(),
				});
				void refreshDockerBackups(queryClient);
				const job = await waitForJob(jobId);
				if (!job)
					toast(`Backup of ${stack} is still running`, {
						kind: "info",
						sub: "The link to it broke. It may still finish.",
					});
				else if (jobDidNotSucceed(job))
					toast.error(
						`Backup of ${stack} failed`,
						new Error(job.message || "The backup stopped early."),
					);
				else toast(`Backup of ${stack} finished`, { kind: "success" });
			} catch (error) {
				toast.error(`Could not back up ${stack}`, error);
			} finally {
				mark(stack, false);
				void refreshDockerBackups(queryClient);
				void queryClient.invalidateQueries({ queryKey: volumesKey });
			}
		},
		[queryClient, toast],
	);
	return { start, isRunning: (stack: string) => active.has(stack) };
}

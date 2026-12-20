import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/components/ui/toast";
import { jobDidNotSucceed, waitForJob } from "@/features/docker/wait-for-job";
import { refreshBackups, useItemActions } from "../queries";

/** Checks one backup of an item (the newest when `pointId` is left out) and says how it went in a toast. */
export function useVerify(itemId: string) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { verify } = useItemActions();
	return async (pointId?: string) => {
		const handle = toast("Checking the backup…", { kind: "busy" });
		try {
			const started = await verify.mutateAsync({
				id: itemId,
				...(pointId ? { pointId } : {}),
			});
			const job = await waitForJob(started.jobId);
			// the badge "Verified" and the check's time come from the lists: fetch them again now, not at the next poll
			void refreshBackups(queryClient);
			if (jobDidNotSucceed(job))
				handle.update(job?.message || "The check found a problem", {
					kind: "error",
				});
			else handle.update("The backup is intact", { kind: "success" });
		} catch (cause) {
			handle.update(
				cause instanceof Error ? cause.message : "The check failed",
				{ kind: "error" },
			);
		}
	};
}

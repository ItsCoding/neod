import type { StackDataOld } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { formatSize } from "@/features/docker/format";
import { refreshVolumes } from "@/features/docker/queries";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";

export type OldCopy = Pick<
	StackDataOld,
	"id" | "name" | "placeName" | "bytes" | "why" | "gone"
> & { stack: string };

/**
 * "Delete the old copy": asks once, and says what the app has besides. `onStarted` gets the job. A copy on a disk neod does not know any
 * more is only taken off the list, without a job.
 */
export function DeleteCopyDialog({
	copy,
	onClose,
	onStarted,
}: {
	copy: OldCopy;
	onClose: () => void;
	onStarted: (jobId: string) => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	if (copy.gone)
		return (
			<ConfirmDialog
				open
				onOpenChange={(open) => !open && onClose()}
				title="Take this copy off the list?"
				confirmLabel="Take off the list"
				message={`neod does not know the disk any more that this copy of ${copy.name} of ${copy.stack} is on, so it cannot delete it. It is only taken off the list. What is on that disk stays there.`}
				onConfirm={async () => {
					await trpcClient.stacks.data.deleteCopy.mutate({ id: copy.id });
					refreshVolumes(queryClient);
					toast("Taken off the list", { kind: "success" });
				}}
			/>
		);
	const size = copy.bytes === null ? "" : ` (${formatSize(copy.bytes)})`;
	const which = copy.why === "tried" ? "unused" : "old";
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Delete the ${which} copy?`}
			danger
			confirmLabel={`Delete the ${which} copy`}
			message={
				copy.why === "moved"
					? `${copy.name} of ${copy.stack} was moved. Its old copy on ${copy.placeName}${size} is deleted for good. The app does not use it; the data it uses now stays.`
					: copy.why === "tried"
						? `${copy.stack} had started on this copy of ${copy.name} and went back to its old place. What it wrote here meanwhile is nowhere else. The copy on ${copy.placeName}${size} is deleted for good. The data the app uses now stays.`
						: `This is ${copy.name} of the deleted app ${copy.stack}, on ${copy.placeName}${size}. It is the only copy, unless there is a backup. It is deleted for good.`
			}
			onConfirm={async () => {
				const { jobId } = await trpcClient.stacks.data.deleteCopy.mutate({
					id: copy.id,
				});
				// its disk was forgotten a moment ago: then it was only taken off the list
				if (jobId) onStarted(jobId);
				else refreshVolumes(queryClient);
			}}
		/>
	);
}

/** Follows the deletion of a copy: the lists are read again at its end, and a failure is said. */
export function useCopyDeletion(jobId: string | null, onEnd: () => void) {
	const toast = useToast();
	const queryClient = useQueryClient();
	return useWatchJob(jobId, {
		onDone: (job) => {
			refreshVolumes(queryClient);
			if (job.state === "succeeded")
				toast("Old copy deleted", { kind: "success" });
			else toast.error("The old copy was not deleted", new Error(job.message));
			onEnd();
		},
	});
}

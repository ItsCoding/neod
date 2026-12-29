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
	| "id"
	| "name"
	| "placeName"
	| "bytes"
	| "why"
	| "ran"
	| "gone"
	| "last"
	| "held"
> & { stack: string };

/** What a copy is called, and what is said of how it came to be. */
export const COPY_WORDS: Record<
	StackDataOld["why"],
	{ which: string; past: string }
> = {
	moved: { which: "old", past: "moved" },
	kept: { which: "old", past: "kept" },
	unused: { which: "unused", past: "the app went back" },
	tried: { which: "second", past: "move ended" },
	unfinished: { which: "unfinished", past: "not finished" },
};

/** Where the app ran after a move that was ended in the middle: under the copy, and before it is deleted. */
export const RAN_WORDS: Record<
	NonNullable<StackDataOld["ran"]>,
	{ line: string; ask: string }
> = {
	here: {
		line: "the app ran here after the move, so this copy may be the newer one",
		ask: "The app ran on this copy after the move, so it may hold what the app wrote last",
	},
	inUse: {
		line: "the app ran on its new place, so this copy is likely the older one",
		ask: "The app ran on the copy it uses now, so this one is likely the older one",
	},
};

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
	const which = COPY_WORDS[copy.why].which;
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Delete the ${which} copy?`}
			danger
			confirmLabel={`Delete the ${which} copy`}
			message={`${copy.last ? LAST : ""}${messageFor(copy, size)}`}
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

const LAST =
	"neod cannot reach the data the app uses now. This may be the last copy you can reach. ";

function messageFor(copy: OldCopy, size: string): string {
	const { name, stack, placeName } = copy;
	const where = `on ${placeName}${size}`;
	switch (copy.why) {
		case "moved":
			return `${name} of ${stack} was moved. Its old copy ${where} is deleted for good. The app does not use it; the data it uses now stays.`;
		case "unused":
			return `${stack} was to move to this copy of ${name} and went back to its old place. The app never wrote here. The copy ${where} is deleted for good. The data the app uses now stays.`;
		case "tried":
			return `A move of ${name} of ${stack} was ended before it was over${copy.ran ? `. ${RAN_WORDS[copy.ran].ask}` : ", and neod does not know which copy is the newer one"}. Look at the app first: does it have everything? The copy ${where} is deleted for good.`;
		case "unfinished":
			return `This copy of ${name} of ${stack} was never finished, so it holds a part of the data at most. The copy ${where} is deleted for good.`;
		case "kept":
			return `This is ${name} of the deleted app ${stack}, ${where}. It may be the only copy, unless there is a backup. It is deleted for good.`;
	}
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

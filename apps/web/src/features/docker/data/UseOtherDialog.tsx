import type { StackDataView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { formatWhen } from "@/features/docker/format";
import { refreshVolumes, stackDetailKey } from "@/features/docker/queries";
import { trpcClient } from "@/lib/trpc";

/** "Go on with the other copy": for an app whose disk is away. Says that the copy is older, and that nothing is brought together later. */
export function UseOtherDialog({
	name,
	other,
	timeZone,
	onClose,
}: {
	name: string;
	other: NonNullable<StackDataView["other"]>;
	timeZone: string | undefined;
	onClose: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const when = formatWhen(other.at, Date.now(), timeZone);
	const age = other.older
		? `The copy on ${other.placeName} is older: it was left as it is ${when}, and what ${name} wrote after that is not in it.`
		: `neod does not know whether the copy on ${other.placeName}, left as it is ${when}, is older. What ${name} wrote last may be missing in it.`;
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Go on with the other copy?"
			confirmLabel="Use the other copy"
			danger={other.older}
			message={`${age}${other.skipped ? ` ${other.skipped}.` : ""} Nothing is deleted: the data on the disk that is away stays on the list below. There is no way back: neod cannot switch ${name} to that data again, also when the disk is back in five minutes, and does not bring the two together. If the disk may come back, wait for it. Press Start afterwards.`}
			onConfirm={async () => {
				const { place } = await trpcClient.stacks.data.useOther.mutate({
					name,
				});
				refreshVolumes(queryClient);
				void queryClient.invalidateQueries({ queryKey: stackDetailKey(name) });
				toast(`${name} uses the copy on ${place} now`, { kind: "success" });
			}}
		/>
	);
}

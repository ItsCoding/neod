import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { refreshVolumes, stackDetailKey } from "@/features/docker/queries";
import { trpcClient } from "@/lib/trpc";

/** Ends a move nothing works on any more. Nothing is deleted; the place the app does not use goes on the list of its copies. */
export function EndMoveDialog({
	name,
	comparing,
	onClose,
}: {
	name: string;
	/** neod compares both copies: ending the move stops that. */
	comparing: boolean;
	onClose: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="End the open move?"
			confirmLabel="End the open move"
			message={
				comparing
					? `neod stops comparing, and ${name} goes back to its old place. When the disk of that place is away, it stays on the new one. Nothing is deleted: the other copy goes on the list below.`
					: `Nothing is deleted. ${name} keeps the place it uses now. The other copy goes on the list below, for neod cannot tell which of the two is newer. Look at the app before you delete it.`
			}
			onConfirm={async () => {
				const { uses, listed } = await trpcClient.stacks.data.endMove.mutate({
					name,
				});
				refreshVolumes(queryClient);
				void queryClient.invalidateQueries({ queryKey: stackDetailKey(name) });
				const sub = [
					uses.length > 0 ? `The app uses ${uses.join(" and ")}` : null,
					listed.length > 0 ? `on the list: ${listed.join(" and ")}` : null,
				]
					.filter(Boolean)
					.join("; ");
				toast("The move is ended", {
					kind: "success",
					...(sub ? { sub } : {}),
				});
			}}
		/>
	);
}

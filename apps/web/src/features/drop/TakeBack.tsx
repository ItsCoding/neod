import { DROP_GUEST_KEEP_DAYS } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { forgetItem } from "./draft";
import { type Entry, nameOf } from "./entry-model";
import { refreshLinks, useItemActions } from "./queries";

const WORDS: Record<
	Entry["kind"],
	{ title: string; message: string; confirm: string }
> = {
	link: {
		title: "Take back the link?",
		message:
			"The link stops working at once. Whoever opens it sees “Not available”. What was already downloaded stays with them.",
		confirm: "Take back",
	},
	device: {
		title: "Take it back?",
		message:
			"It is removed from neod and from the list on all your devices. A copy already downloaded stays there.",
		confirm: "Take back",
	},
	room: {
		title: "Close the room?",
		message: `Nobody can open it any more. What guests sent stays in your list for ${DROP_GUEST_KEEP_DAYS} days unless you keep it.`,
		confirm: "Close room",
	},
	receive: {
		title: "Take back the link?",
		message: `Nobody can send you files through it any more. What you received stays in your list for ${DROP_GUEST_KEEP_DAYS} days unless you keep it.`,
		confirm: "Take back",
	},
	received: {
		title: "Delete this file?",
		message: "It is deleted for good.",
		confirm: "Delete",
	},
};

/** Asks, and then takes back what a row stands for. */
export function TakeBack({
	entry,
	onClose,
	onDone,
}: {
	entry: Entry;
	onClose: () => void;
	/** It was taken back (or closed, or deleted). */
	onDone?: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const { remove } = useItemActions();
	const words = WORDS[entry.kind];

	const takeBack = async () => {
		if (entry.kind === "device" || entry.kind === "received") {
			remove.mutate(entry.id);
			forgetItem(entry.id);
			onDone?.();
			return;
		}
		await retryAfterConfirm(
			(): Promise<unknown> =>
				entry.kind === "room"
					? trpcClient.drop.rooms.close.mutate({ id: entry.id })
					: trpcClient.drop.links.revoke.mutate({ id: entry.id }),
		);
		refreshLinks(queryClient);
		toast(entry.kind === "room" ? "Room closed" : "Taken back", {
			kind: "success",
		});
		onDone?.();
	};

	return (
		<ConfirmDialog
			open
			danger
			title={words.title}
			message={
				<>
					<b className="dr-what">{nameOf(entry)}</b>
					{words.message}
				</>
			}
			confirmLabel={words.confirm}
			onConfirm={takeBack}
			onOpenChange={(open) => !open && onClose()}
		/>
	);
}

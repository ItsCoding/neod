import {
	DROP_GUEST_KEEP_DAYS,
	type DropHandoutsView,
	type DropItemRemoved,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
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

const quoted = (all: { title: string }[]) =>
	all.map((one) => `"${one.title}"`).join(", ");

/** Where else the file is handed out from, and whether the copies go too. */
function Handouts({
	found,
	failed,
	withCopies,
	onWithCopies,
}: {
	found: DropHandoutsView | undefined;
	failed: boolean;
	withCopies: boolean;
	onWithCopies: (next: boolean) => void;
}) {
	if (failed) {
		return (
			<span className="dr-also">
				neod could not check whether a link still hands out a copy. Look at your
				links afterwards.
			</span>
		);
	}
	if (!found) return null;
	const { copies, links, rooms } = found;
	const one = copies.length === 1;
	return (
		<>
			{links.length > 0 ? (
				<span className="dr-also">
					{links.length === 1 ? "Its link stops" : "Its links stop"} working
					too.
				</span>
			) : null}
			{rooms.length > 0 ? (
				<span className="dr-also">
					It also goes from the {rooms.length === 1 ? "room" : "rooms"}{" "}
					{quoted(rooms)}.
				</span>
			) : null}
			{copies.length > 0 ? (
				<span className="dr-also">
					<span>
						{one ? "A link also hands" : "Links also hand"} out a copy of this
						file: {quoted(copies)}.
					</span>
					<Checkbox
						label={
							one ? "Take back that link too" : "Take back those links too"
						}
						checked={withCopies}
						onChange={(event) => onWithCopies(event.target.checked)}
					/>
					{withCopies ? (
						<span>
							{one
								? "Its other files can no longer be opened through it."
								: "Their other files can no longer be opened through them."}
						</span>
					) : (
						<span role="status">
							{one
								? "The link goes on and still hands out a copy of this file."
								: "The links go on and still hand out a copy of this file."}
						</span>
					)}
				</span>
			) : null}
		</>
	);
}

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
	const file = entry.kind === "device" || entry.kind === "received";
	const [withCopies, setWithCopies] = useState(true);
	const handouts = useQuery({
		queryKey: ["drop", "handouts", entry.id],
		queryFn: () => trpcClient.drop.items.handouts.query({ id: entry.id }),
		enabled: file,
		// asked each time: a link may have been made a moment ago
		gcTime: 0,
		retry: false,
	});

	const takeBack = async () => {
		if (file) {
			// what the dialog shows goes along: when more hands the file out by now, nothing is removed
			const found = handouts.data;
			const input = {
				id: entry.id,
				...(found
					? {
							seen: [...found.copies, ...found.links, ...found.rooms].map(
								(one) => one.id,
							),
							takeBack: withCopies ? found.copies.map((copy) => copy.id) : [],
						}
					: {}),
			};
			let answer: DropItemRemoved;
			try {
				answer = await remove.mutateAsync(input);
			} catch {
				// said by a toast, and the row is back
				return;
			}
			if (!answer.ok) {
				queryClient.setQueryData(
					["drop", "handouts", entry.id],
					answer.handouts,
				);
				throw new Error("Something new hands out this file. Look again.");
			}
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
					{file ? (
						<Handouts
							found={handouts.data}
							failed={handouts.isError}
							withCopies={withCopies}
							onWithCopies={setWithCopies}
						/>
					) : null}
				</>
			}
			confirmLabel={words.confirm}
			// not before it is known what else hands the file out
			confirmDisabled={file && handouts.isPending}
			onConfirm={takeBack}
			onOpenChange={(open) => !open && onClose()}
		/>
	);
}

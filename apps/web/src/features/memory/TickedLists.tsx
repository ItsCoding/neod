import { itemHasNotes, listHasNotes, type MemoryList } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { plural } from "./model";
import { memoryKeys } from "./queries";
import { visible } from "./safe-text";

// The lists ticked with the `neod` command on a computer: nothing of a list is sent before the owner confirms it here.

const KEY = [...memoryKeys.computers, "lists"] as const;

const counted = (item: MemoryList["items"][number]) =>
	[
		item.answer === "yes" ? "Yes" : "Only facts",
		item.older ? "with older chats" : "from now on",
		item.sessions === null ? null : plural(item.sessions, "chat"),
		item.notes === null || !itemHasNotes(item)
			? null
			: plural(item.notes, "note"),
	]
		.filter(Boolean)
		.join(", ");

export function TickedLists() {
	const interval = useInFrontInterval(5_000, KEY);
	const lists = useQuery({
		queryKey: KEY,
		queryFn: () => trpcClient.memory.lists.waiting.query(),
		refetchInterval: interval,
	});
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const decide = useMutation({
		// a list with notes asks for the password, once for the whole list
		mutationFn: (input: { id: string; confirm: boolean }) =>
			retryAfterConfirm(() => trpcClient.memory.lists.decide.mutate(input)),
		onError: (error) => {
			if (!isConfirmCancelled(error))
				toast(errorText(error), { kind: "error" });
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: memoryKeys.all }),
	});

	return (lists.data ?? []).map((list) => {
		const computer = visible(list.computer);
		const title = `Remember ${plural(list.items.length, "project")} from ${computer}?`;
		return (
			<section className="card mm-ticked-card" key={list.id} aria-label={title}>
				<div className="card-h">
					<h2 className="card-title">{title}</h2>
				</div>
				<div className="card-b">
					<p className="mm-p">
						Ticked with the neod command on {computer}; neod has the names,
						folders and counts of these projects. No conversation and no note is
						sent before you confirm. A Yes then sends messages, answers,
						commands, file changes and the repository address, after removing
						the secrets it recognises.
					</p>
					{listHasNotes(list.items) ? (
						<p className="mm-p">
							Their claude-mem notes are imported too where older chats are
							included, so neod asks for your password once.
						</p>
					) : null}
					{list.replaced ? (
						<p className="mm-p">
							This list took the place of an earlier one that still waited.
						</p>
					) : null}
					<ul className="mm-ticked">
						{list.items.map((item) => (
							<li key={`${item.label} ${item.name}`}>
								<b>{visible(item.name)}</b>{" "}
								<span className="t12 dim">
									{visible(item.label)} · {counted(item)}
								</span>
								{item.folders && item.folders.length > 1 ? (
									<span className="t12 dim">
										{" "}
										· folders: {item.folders.map(visible).join(", ")}
									</span>
								) : null}
							</li>
						))}
					</ul>
				</div>
				<div className="card-f mm-cfoot">
					<Button
						disabled={decide.isPending}
						onClick={() => decide.mutate({ id: list.id, confirm: false })}
					>
						No
					</Button>
					<Button
						variant="primary"
						disabled={decide.isPending}
						onClick={() => decide.mutate({ id: list.id, confirm: true })}
					>
						Remember these
					</Button>
				</div>
			</section>
		);
	});
}

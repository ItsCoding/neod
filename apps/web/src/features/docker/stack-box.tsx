import type { BoxView, Stack, StackDetail } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BoxChip } from "@/components/BoxChip";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import type { StatusKind } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import {
	FullAccessOnly,
	useJobRefusal,
} from "@/features/access/FullAccessOnly";
import {
	BUSY_TEXT,
	isAway,
	isCutOff,
	stateBadge,
} from "@/features/docker/format";
import {
	revisionsKey,
	stackDetailKey,
	stacksKey,
} from "@/features/docker/queries";
import {
	type MachineBoxes,
	useMachineBoxes,
} from "@/features/machines/useMachineBoxes";
import { whyNot } from "@/features/settings/boxes/labels";
import { formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";

// What is shown of a stack that is on a second box. A stack of this server has no `box`: nothing here changes it.

/** A box that is not there, in a word or two: for a row, a status and the line under the title. */
export function awayWord(box: BoxView | undefined): string {
	switch (box?.link) {
		case "connecting":
			return "connecting";
		case "refused":
			return "not connected";
		case "mismatch":
			return box.update && box.update.step !== "failed"
				? "being updated"
				: "needs an update";
		default:
			return "offline";
	}
}

/** The box of a stack as its screens name it; undefined for a stack of this server. */
export function stackBox(
	stack: { box?: string; offlineSince?: number },
	boxes: MachineBoxes,
) {
	if (!stack.box) return undefined;
	const box = boxes.byId.get(stack.box);
	// the boxes were read and this one is not among them
	const removed = !box && boxes.local !== undefined;
	const name =
		box?.name ?? (removed ? "a computer that was removed" : "another computer");
	const thisName = boxes.local?.name ?? "this server";
	return {
		id: stack.box,
		box,
		name,
		thisName,
		removed,
		/** Why nothing can be asked of it now, as the box's own banner says it. */
		away: removed
			? "That computer is not one of your computers any more."
			: stack.offlineSince === undefined
				? undefined
				: ((box && whyNot(box, thisName)) ?? `${name} is offline.`),
	};
}

/** A stack's name as a message says it: with its box when it is not on this server. */
export const onStackBox = (
	stack: { name: string; box?: string },
	boxes: MachineBoxes,
): string => {
	const far = stackBox(stack, boxes);
	return far ? `${stack.name} on ${far.name}` : stack.name;
};

/** The chip of a stack's box. Nothing with one box. */
export function StackBoxChip({
	stack,
	boxes,
	large,
}: {
	stack: { box?: string };
	boxes: MachineBoxes;
	large?: boolean;
}) {
	const far = stackBox(stack, boxes);
	if (far)
		return (
			<BoxChip
				name={far.removed ? "removed computer" : far.name}
				color={far.box?.color ?? "gray"}
				large={large}
			/>
		);
	const local = boxes.multi ? boxes.byId.get("local") : undefined;
	return local ? (
		<BoxChip name={local.name} color={local.color} large={large} />
	) : null;
}

/** What a stack's status reads: the box's state first, then a cut off deploy, then its own. */
export function stackStatus(
	stack: Stack,
	boxes: MachineBoxes,
	cutAt?: string,
): {
	kind: StatusKind;
	label: string;
	sub?: string | undefined;
	asleep?: boolean | undefined;
	pending?: boolean;
} {
	const far = stackBox(stack, boxes);
	if (far?.removed) return { kind: "stopped", label: "Computer removed" };
	if (far && isAway(stack)) {
		if (stack.busy)
			return {
				kind: "info",
				label: `Waiting for ${far.name}`,
				sub: stack.busy.op === "deploy" ? "deploy was running" : undefined,
				pending: true,
			};
		const link = far.box?.link;
		const word = awayWord(far.box);
		const label = word.charAt(0).toUpperCase() + word.slice(1);
		if (link === "mismatch" || link === "refused" || link === "connecting")
			return { kind: "warn", label };
		return {
			kind: "stopped",
			label,
			sub: `since ${formatTime(stack.offlineSince ?? 0)}`,
		};
	}
	if (stack.busy)
		return { kind: "info", label: BUSY_TEXT[stack.busy.op], pending: true };
	if (isCutOff(stack))
		return { kind: "warn", label: "Deploy cut off", sub: cutAt };
	const badge = stateBadge(stack.state, stack.sleep);
	return {
		...badge,
		sub:
			stack.state === "crashloop"
				? `${stack.restarts10m} restarts`
				: stack.pendingApproval
					? "needs review"
					: undefined,
	};
}

/**
 * Where a cut off deploy stopped, from the note of its revision. Read only for a stack that has one. `title` is the sentence
 * without the advice; `at` the short form for a list.
 */
export function useCutOff(stack: Stack, boxes: MachineBoxes) {
	const cut = isCutOff(stack);
	const revisions = useQuery({
		queryKey: revisionsKey(stack.name),
		queryFn: () =>
			trpcClient.stacks.revisions.query({ name: stack.name, limit: 50 }),
		enabled: cut,
	});
	if (!cut) return undefined;
	const rev = stack.lastDeploy?.rev;
	const note = revisions.data?.find((r) => r.rev === rev)?.note ?? "";
	const step = note.match(/«([^»]*)»/)?.[1];
	const at = step
		? `at “${step}”`
		: note.includes("before it started")
			? "before it started"
			: undefined;
	const name = stackBox(stack, boxes)?.name ?? "another computer";
	return {
		at,
		title: `The deploy of ${stack.name} on ${name} was cut off${at ? ` ${at}` : ""}`,
	};
}

/**
 * The other box of a stack that is named only (dialogs), from the lists already read. `away` follows the box itself, so a
 * dialog that stays open sees the connection go and come back.
 */
export function useStackFar(name: string) {
	const queryClient = useQueryClient();
	const stack =
		queryClient
			.getQueryData<Stack[]>(stacksKey)
			?.find((s) => s.name === name) ??
		queryClient.getQueryData<StackDetail>(stackDetailKey(name));
	const boxes = useMachineBoxes(Boolean(stack?.box));
	if (!stack?.box) return undefined;
	const box = boxes.byId.get(stack.box);
	return stackBox(
		{
			box: stack.box,
			...(box
				? box.link === "online"
					? {}
					: { offlineSince: box.since }
				: stack.offlineSince === undefined
					? {}
					: { offlineSince: stack.offlineSince }),
		},
		boxes,
	);
}

/** While a deploy or a delete waits for its box: it goes on there, and the only thing to do is to cancel it, sent when the box is back. */
export function BoxLost({
	box,
	jobId,
	what = "deploy",
}: {
	box: string;
	jobId: string;
	what?: "deploy" | "delete";
}) {
	const toast = useToast();
	const refused = useJobRefusal(
		what === "delete" ? "stack.delete" : "stack.deploy",
	);
	const cancel = useMutation({
		mutationFn: () => trpcClient.jobs.cancel.mutate({ id: jobId }),
		onSuccess: () =>
			toast(`The cancel is sent to ${box} when it is back`, { kind: "info" }),
		onError: (error) => toast.error(`Could not cancel on ${box}`, error),
	});
	return (
		// the wrapper puts the button under the text on a phone
		<div className="bx-away">
			<Banner
				kind="warn"
				title={`The connection to ${box} was lost`}
				action={
					refused ? undefined : (
						<Button
							size="sm"
							disabled={cancel.isSuccess}
							loading={cancel.isPending}
							onClick={() => cancel.mutate()}
						>
							Cancel the {what}
						</Button>
					)
				}
			>
				The {what} keeps running on {box}. neod looks at it again as soon as{" "}
				{box} answers, and carries on from where it is. You do not need to do
				anything.
				{refused ? <FullAccessOnly>{refused}</FullAccessOnly> : null}
			</Banner>
		</div>
	);
}
